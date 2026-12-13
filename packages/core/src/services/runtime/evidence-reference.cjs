const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
function readSafe(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error('Unsafe evidence reference');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try { const opened=fs.fstatSync(fd); if (!opened.isFile() || opened.nlink!==1 || opened.size>1024*1024 || opened.ino!==stat.ino || opened.dev!==stat.dev) throw Error('Evidence reference changed during read'); const bytes=fs.readFileSync(fd); const text=bytes.toString('utf8'); if(bytes.length>1024*1024||!Buffer.from(text,'utf8').equals(bytes))throw Error('Reference must be bounded valid UTF-8 text'); return text; } finally { fs.closeSync(fd); }
}
const tools=[];
const allowedArgumentKeys=['kind','file','repoKey','baseSha','startLine','lineCount','startCharacter'];
function referenceContent(ref,context) {
    let root;
    if(ref.kind==='source') {
      const binding=context.sourceRoots?.find(r=>r.repoKey===ref.repoKey&&r.baseSha===ref.baseSha);
      if(!binding || !context.repoVersions?.some(r=>r.repoKey===ref.repoKey&&r.baseSha===ref.baseSha)) throw Error('Reference source version is outside this run');
      root=binding.directory;
    } else root=context.evidenceDirectory;
    if(!path.isAbsolute(root||'') || fs.realpathSync(root)!==path.resolve(root) || fs.lstatSync(root).isSymbolicLink()) throw Error('Unsafe reference root');
    const parts=ref.file.split('/');
    if(parts.some(p=>!/^[-A-Za-z0-9_.]+$/.test(p)||p==='.'||p==='..') || (ref.kind==='artifact'&&parts.length!==1)) throw Error('Reference path must stay within its scope');
    let file=root;
    for(const part of parts) { file=path.join(file,part); if(fs.lstatSync(file).isSymbolicLink()) throw Error('Reference links are forbidden'); }
    return readSafe(file);
}
tools.push({name:'inspect_reference',description:'Read a bounded literal excerpt and return SHA-256 and byte count for citing a flat run artifact or a source file under a pinned sourceRoot. Source requires repoKey and baseSha. Omit them for artifacts. Excerpts allow up to 100 lines and 8000 characters. Before submitting a review, the entry must read each configured executionPolicy.policy.testSelection.reviewOriginalArtifacts file in full in a single call in the same turn. Use kind=artifact, startLine=1, startCharacter=0 and a lineCount that covers the file (up to 100). Check that the result is untruncated and matches the configured SHA-256.',inputSchema:{type:'object',properties:{kind:{enum:['artifact','source'],description:'Reference scope: "source" for a repository file (requires repoKey and baseSha) or "artifact" for a flat run evidence file (omit repoKey and baseSha).'},file:{type:'string',description:'Relative file path within the selected scope (e.g. "index.js" or "report.md"). Use "file", not "path".'},repoKey:{type:'string',description:'Repository key from repoVersions; required when kind is "source", omitted when kind is "artifact".'},baseSha:{type:'string',description:'Fixed 40-char commit SHA from repoVersions; required when kind is "source", omitted when kind is "artifact".'},startLine:{type:'integer',minimum:1,description:'1-based starting line number (default 1).'},startCharacter:{type:'integer',minimum:0,maximum:1048576,description:'0-based character offset within the selected lines (default 0).'},lineCount:{type:'integer',minimum:1,maximum:100,description:'Number of lines to read from startLine (1..100, default 20). Use "lineCount", not "endLine".'}},required:['kind','file'],additionalProperties:false},annotations:{readOnlyHint:true}});
function handle({directory,context,name,args}) {
  if(name==='inspect_reference') {
    const allowedKeys=allowedArgumentKeys.join(', ');
    if(!args||typeof args!=='object'||Array.isArray(args))throw Error(`inspect_reference arguments must be an object with only these allowed keys: ${allowedKeys}`);
    const unexpectedKeys=Object.keys(args).filter(k=>!allowedArgumentKeys.includes(k));
    if(unexpectedKeys.length)throw Error(`Unexpected inspect_reference argument key(s): ${unexpectedKeys.join(', ')}. Allowed keys: ${allowedKeys}`);
    if(!['artifact','source'].includes(args.kind)||typeof args.file!=='string'||args.file.length===0||args.file.length>256)throw Error('inspect_reference requires kind ("artifact" or "source") and file (a non-empty string <= 256 chars)');
    if(args.kind==='source'&&(typeof args.repoKey!=='string'||args.repoKey.length===0||typeof args.baseSha!=='string'||args.baseSha.length===0))throw Error('Source references require repoKey and baseSha as non-empty strings');
    if(args.kind==='artifact'&&(args.repoKey!==undefined||args.baseSha!==undefined))throw Error('Artifact references do not accept source bindings');
    const start=args.startLine??1,count=args.lineCount??20,offset=args.startCharacter??0;
    if(!Number.isSafeInteger(offset)||offset<0||offset>1048576||!Number.isSafeInteger(start)||start<1||!Number.isSafeInteger(count)||count<1||count>100)throw Error('Invalid excerpt bounds: startLine must be a safe integer >= 1; lineCount must be a safe integer in 1..100; startCharacter must be a safe integer in 0..1048576');
    const text=referenceContent(args,context),lines=text.split('\n');
    if(start>lines.length)throw Error('Excerpt starts beyond file');
    const selected=lines.slice(start-1,start-1+count).join('\n');
    if(offset>selected.length)throw Error('Excerpt character offset is beyond selection');
    return {kind:args.kind,file:args.file,...(args.kind==='source'?{repoKey:args.repoKey,baseSha:args.baseSha}:{}),sha256:digest(text),bytes:Buffer.byteLength(text),excerpt:selected.slice(offset,offset+8000),startCharacter:offset,nextCharacter:selected.length>offset+8000?offset+8000:null,startLine:start,lineCount:Math.min(count,lines.length-start+1),totalLines:lines.length,truncated:selected.length>offset+8000};
  }
  throw Error('Unknown evidence reference tool');
}
module.exports={tools,handle};
