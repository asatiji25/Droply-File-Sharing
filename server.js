require("dotenv").config();
const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const app = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("sslmode=require") ? { rejectUnauthorized: false } : undefined
});
const storageDir = path.resolve(process.env.STORAGE_DIR || "./storage");
const MAX_SIZE = Number(process.env.MAX_FILE_SIZE_MB || 500) * 1024 * 1024;
const CHUNK_SIZE = 5 * 1024 * 1024;
const TTL_HOURS = Math.min(168, Math.max(1, Number(process.env.SHARE_TTL_HOURS || 24)));

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  store: new PgSession({ pool, tableName: "session", createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "development-only-change-this-secret",
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 7 * 24 * 60 * 60 * 1000 }
}));
app.use(express.static(path.join(__dirname, "public")));
app.use("/storage", (req,res)=>res.status(404).end());

const asyncRoute = fn => (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next);
const auth = (req,res,next) => req.session.user ? next() : res.status(401).json({error:"Please log in to continue."});
const safeName = name => path.basename(String(name || "download").replace(/[\r\n"]/g, "_"));
const randomCode = () => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  let s = ""; for (let i=0;i<8;i++) s += alphabet[bytes[i] % alphabet.length];
  return `DRP-${s.slice(0,4)}-${s.slice(4)}`;
};

app.get("/api/health", (req,res)=>res.json({ok:true, service:"Droply"}));
app.get("/api/me", (req,res)=>res.json({user:req.session.user || null}));
app.post("/api/register", asyncRoute(async(req,res)=>{
  const email = String(req.body.email||"").trim().toLowerCase();
  const password = String(req.body.password||"");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:"Enter a valid email address."});
  if (password.length < 8) return res.status(400).json({error:"Password must contain at least 8 characters."});
  const hash = await bcrypt.hash(password,12);
  try {
    const r = await pool.query("INSERT INTO users(email,password_hash) VALUES($1,$2) RETURNING id,email",[email,hash]);
    req.session.user = r.rows[0]; res.json({user:r.rows[0]});
  } catch(e) { if(e.code==="23505") return res.status(409).json({error:"An account with this email already exists."}); throw e; }
}));
app.post("/api/login", asyncRoute(async(req,res)=>{
  const email = String(req.body.email||"").trim().toLowerCase(), password=String(req.body.password||"");
  const r=await pool.query("SELECT id,email,password_hash FROM users WHERE email=$1",[email]);
  if(!r.rowCount || !(await bcrypt.compare(password,r.rows[0].password_hash))) return res.status(401).json({error:"Email or password is incorrect."});
  req.session.user={id:r.rows[0].id,email:r.rows[0].email}; res.json({user:req.session.user});
}));
app.post("/api/logout",(req,res)=>req.session.destroy(()=>res.json({ok:true})));

app.post("/api/uploads/init",auth,asyncRoute(async(req,res)=>{
  const name=safeName(req.body.name), size=Number(req.body.size), type=String(req.body.type||"application/octet-stream");
  if(!name || !Number.isSafeInteger(size) || size<1 || size>MAX_SIZE) return res.status(400).json({error:`Choose a file between 1 byte and ${Math.round(MAX_SIZE/1024/1024)} MB.`});
  const totalChunks=Math.ceil(size/CHUNK_SIZE), id=crypto.randomUUID(), storageName=`${id}.part`;
  await fsp.mkdir(storageDir,{recursive:true});
  const file=path.join(storageDir,storageName);
  await fsp.writeFile(file,Buffer.alloc(0),{flag:"wx"});
  await pool.query(`INSERT INTO uploads(id,owner_id,original_name,mime_type,total_size,chunk_size,total_chunks,storage_name)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,req.session.user.id,name,type,size,CHUNK_SIZE,totalChunks,storageName]);
  res.json({id,chunkSize:CHUNK_SIZE,totalChunks,receivedChunks:[]});
}));
app.get("/api/uploads/:id/status",auth,asyncRoute(async(req,res)=>{
  const r=await pool.query("SELECT id,total_size,chunk_size,total_chunks,received_chunks,status FROM uploads WHERE id=$1 AND owner_id=$2",[req.params.id,req.session.user.id]);
  if(!r.rowCount) return res.status(404).json({error:"Upload not found."});
  res.json(r.rows[0]);
}));
app.put("/api/uploads/:id/chunks/:index",auth,asyncRoute(async(req,res)=>{
  const idx=Number(req.params.index);
  const r=await pool.query("SELECT * FROM uploads WHERE id=$1 AND owner_id=$2 FOR UPDATE",[req.params.id,req.session.user.id]);
  if(!r.rowCount) return res.status(404).json({error:"Upload not found."});
  const u=r.rows[0];
  if(u.status!=="uploading") return res.status(409).json({error:"This upload is no longer active."});
  if(!Number.isInteger(idx)||idx<0||idx>=u.total_chunks) return res.status(400).json({error:"Invalid chunk number."});
  if(u.received_chunks.includes(idx)) return res.json({ok:true,alreadyReceived:true});
  const chunksDir=path.join(storageDir,`${u.id}.chunks`); await fsp.mkdir(chunksDir,{recursive:true});
  const out=path.join(chunksDir,`${idx}.chunk`);
  const chunks=[];
  for await (const c of req) chunks.push(c);
  const buf=Buffer.concat(chunks);
  const expected=Math.min(u.chunk_size,Number(u.total_size)-idx*u.chunk_size);
  if(buf.length!==expected) return res.status(400).json({error:"Chunk size mismatch. Please retry this chunk."});
  await fsp.writeFile(out,buf,{flag:"wx"}).catch(async e=>{if(e.code!=="EEXIST")throw e;});
  const updated=await pool.query("UPDATE uploads SET received_chunks=array_append(received_chunks,$1) WHERE id=$2 AND NOT ($1=ANY(received_chunks)) RETURNING received_chunks",[idx,u.id]);
  res.json({ok:true,receivedChunks:updated.rows[0]?.received_chunks || u.received_chunks});
}));
app.post("/api/uploads/:id/complete",auth,asyncRoute(async(req,res)=>{
  const r=await pool.query("SELECT * FROM uploads WHERE id=$1 AND owner_id=$2 FOR UPDATE",[req.params.id,req.session.user.id]);
  if(!r.rowCount) return res.status(404).json({error:"Upload not found."});
  const u=r.rows[0];
  if(u.status==="complete") return res.json({ok:true,shareCode:u.share_code,expiresAt:u.expires_at,sha256:u.sha256});
  if(u.received_chunks.length!==u.total_chunks) return res.status(409).json({error:"Some chunks are missing. Resume the upload first."});
  const chunksDir=path.join(storageDir,`${u.id}.chunks`), finalPath=path.join(storageDir,u.storage_name.replace(".part",".bin"));
  const hash=crypto.createHash("sha256");
  const output=fs.createWriteStream(finalPath,{flags:"wx"});
  for(let i=0;i<u.total_chunks;i++){
    const p=path.join(chunksDir,`${i}.chunk`), data=await fsp.readFile(p);
    hash.update(data);
    if(!output.write(data)) await new Promise(resolve=>output.once("drain",resolve));
  }
  await new Promise((resolve,reject)=>{output.end(resolve);output.on("error",reject);});
  const digest=hash.digest("hex");
  let code, collision=true;
  while(collision){code=randomCode(); const c=await pool.query("SELECT 1 FROM uploads WHERE share_code=$1",[code]); collision=c.rowCount>0;}
  const expiresAt=new Date(Date.now()+TTL_HOURS*3600000);
  await pool.query("UPDATE uploads SET status='complete',storage_name=$1,sha256=$2,share_code=$3,expires_at=$4,completed_at=NOW() WHERE id=$5",
    [path.basename(finalPath),digest,code,expiresAt,u.id]);
  await fsp.rm(chunksDir,{recursive:true,force:true});
  res.json({ok:true,shareCode:code,expiresAt,sha256:digest});
}));
app.get("/api/files/mine",auth,asyncRoute(async(req,res)=>{
  const r=await pool.query(`SELECT id,original_name,mime_type,total_size,status,share_code,expires_at,revoked_at,sha256,created_at,completed_at
    FROM uploads WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 100`,[req.session.user.id]);
  res.json({files:r.rows});
}));
app.post("/api/files/:id/revoke",auth,asyncRoute(async(req,res)=>{
  const r=await pool.query("UPDATE uploads SET revoked_at=NOW() WHERE id=$1 AND owner_id=$2 AND status='complete' RETURNING id",[req.params.id,req.session.user.id]);
  if(!r.rowCount) return res.status(404).json({error:"File not found or not shareable."});
  res.json({ok:true});
}));
app.get("/api/retrieve/:code",asyncRoute(async(req,res)=>{
  const code=String(req.params.code||"").toUpperCase();
  const r=await pool.query(`SELECT id,original_name,mime_type,total_size,expires_at FROM uploads
    WHERE share_code=$1 AND status='complete' AND revoked_at IS NULL AND expires_at>NOW()`,[code]);
  if(!r.rowCount) return res.status(404).json({error:"This code is invalid, expired or revoked."});
  const f=r.rows[0]; res.json({file:{id:f.id,name:f.original_name,type:f.mime_type,size:Number(f.total_size),expiresAt:f.expires_at}});
}));
app.get("/api/retrieve/:code/download",asyncRoute(async(req,res)=>{
  const code=String(req.params.code||"").toUpperCase();
  const r=await pool.query(`SELECT id,original_name,mime_type,storage_name FROM uploads
    WHERE share_code=$1 AND status='complete' AND revoked_at IS NULL AND expires_at>NOW()`,[code]);
  if(!r.rowCount) return res.status(404).send("This code is invalid, expired or revoked.");
  const f=r.rows[0], filePath=path.join(storageDir,path.basename(f.storage_name));
  try { await fsp.access(filePath); } catch { return res.status(410).send("The stored file is no longer available."); }
  await pool.query("INSERT INTO downloads(upload_id) VALUES($1)",[f.id]);
  res.download(filePath,safeName(f.original_name));
}));
app.get("/api/files/:id/downloads",auth,asyncRoute(async(req,res)=>{
  const own=await pool.query("SELECT id FROM uploads WHERE id=$1 AND owner_id=$2",[req.params.id,req.session.user.id]);
  if(!own.rowCount) return res.status(404).json({error:"File not found."});
  const r=await pool.query("SELECT downloaded_at FROM downloads WHERE upload_id=$1 ORDER BY downloaded_at DESC LIMIT 100",[req.params.id]);
  res.json({downloads:r.rows});
}));
app.use((err,req,res,next)=>{
  console.error(err);
  if(res.headersSent) return next(err);
  res.status(500).json({error:"Something went wrong. Please try again."});
});
const port=Number(process.env.PORT||3000);
(async()=>{
  await fsp.mkdir(storageDir,{recursive:true});
  await pool.query("SELECT 1");
  app.listen(port,()=>console.log(`Droply running on port ${port}`));
})().catch(e=>{console.error("Startup failed:",e.message);process.exit(1);});
