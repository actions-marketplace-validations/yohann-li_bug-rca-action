// Executes bounded Node checks and records observations, never semantic verdicts.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { assertFixedTracked, pinnedFile } = require('./ci-project.cjs');
const { isolatedProject } = require('./project-isolation.cjs');
const tools = [{
  name: 'run_check',
  description: 'Run an existing flat .js/.cjs script in this run evidence directory with the installed Node 24 permission mode (child-process APIs are disabled). Available when executionPolicy permits script execution and testSelection is absent. Archive the executed snapshot, bounded stdout/stderr, exit, time and source bindings. For host review, comparisons, and assertionMismatch extraction, write one JSON object with input, actual, and optional expected to stdout. Preserve assertions and the actual process exit status. Recorded policy restrictions remain operator instructions, not validated compliance. Enforced restrictions without isolation reject execution. No OS sandbox or model verdict is inferred.',
  inputSchema: {type:'object',properties:{scriptPath:{type:'string'},timeoutMs:{type:'integer',minimum:1,maximum:600000}},required:['scriptPath','timeoutMs'],additionalProperties:false},
  annotations: {readOnlyHint:false},
}];
for (const name of ['check_test_selection','run_tests']) tools.push({name,
  description: name==='check_test_selection' ? 'Validate an operator-owned test plan ID against allowed coverage dimensions, fixed source version and input file hashes, without executing. Catalog coverage is operator-attested.' : 'Execute an operator-approved plan using its bound interpreter, entry, arguments and time budget. Supply only the plan ID. An unsupported isolation policy rejects execution. The receipt records the execution and any structured observation.',
  inputSchema:{type:'object',properties:{planId:{type:'string'}},required:['planId'],additionalProperties:false},annotations:{readOnlyHint:name==='check_test_selection'}});
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
function isExecutionPolicySnapshot(snapshot) {
  const hasOnlyFields = (value, fields) =>
    value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every((field) => fields.includes(field));
  if (!hasOnlyFields(snapshot, ['policyRef', 'sha256', 'policy'])) return false;
  const { policy, policyRef, sha256 } = snapshot;
  return (
    hasOnlyFields(policy, ['schemaVersion', 'enforcement', 'maxCheckMs', 'constraints', 'testSelection']) &&
    policy.schemaVersion === 1 &&
    ['recorded', 'enforced'].includes(policy.enforcement) &&
    Number.isSafeInteger(policy.maxCheckMs) &&
    policy.maxCheckMs >= 1 && policy.maxCheckMs <= 600000 &&
    Array.isArray(policy.constraints) && policy.constraints.length <= 40 &&
    Array.from(policy.constraints).every(
      (value) => typeof value === 'string' && value.length > 0 &&
        value.length <= 2000 && value === value.trim(),
    ) &&
    sha256 === hash(JSON.stringify(policy)) &&
    policyRef === 'execution-policy:' + sha256
  );
}
function directorySafe(dir) {
  if (!path.isAbsolute(dir)) throw Error('Evidence directory must be absolute');
  let current = path.parse(dir).root;
  for (const component of path.relative(current,dir).split(path.sep).filter(Boolean)) {
    current=path.join(current,component);
    const s=fs.lstatSync(current);
    if(!s.isDirectory()||s.isSymbolicLink())throw Error('Unsafe evidence directory; use an ordinary run-owned directory');
  }
}
function selectedPlan(context, planId) {
  const selection=context.executionPolicy?.policy?.testSelection;
  if(!selection || !Array.isArray(selection.plans) || typeof planId!=='string') throw Error('No operator-approved test selection: configure testSelection before executing tests');
  const plan=selection.plans.find(p=>p.id===planId);
  if(!plan) throw Error('Unknown test plan ID; select only from the operator catalog');
  const keys=Object.keys(selection.allowed||{});
  if(!keys.length || Object.keys(plan.coverage||{}).length!==keys.length || keys.some(key=>!Array.isArray(plan.coverage?.[key]) || !plan.coverage[key].length || plan.coverage[key].some(value=>!selection.allowed[key].includes(value)))) throw Error('Test selection exceeds an allowed coverage dimension; do not execute the whole suite, select an approved narrower plan or retain static findings');
  if(!plan.command && (typeof plan.script!=='string' || Buffer.byteLength(plan.script)>65536 || hash(Buffer.from(plan.script))!==plan.scriptSha256)) throw Error('Operator test harness hash mismatch');
  const source=context.sourceRoots?.find(r=>r.repoKey===plan.repoKey&&r.baseSha===plan.baseSha);
  if(!source || !context.repoVersions?.some(r=>r.repoKey===plan.repoKey&&r.baseSha===plan.baseSha)) throw Error('Test plan source version is outside this analysis');
  directorySafe(source.directory);
  if(!Array.isArray(plan.files)||!plan.files.length||plan.files.length>50) throw Error('Test plan needs a bounded input-file inventory');
  const seen=new Set();
  for(const item of plan.files) {
    const parts=typeof item.file==='string'?item.file.split('/'):[];
    if(!parts.length||parts.some(p=>!/^[-A-Za-z0-9_.]+$/.test(p)||p==='.'||p==='..')||seen.has(item.file)) throw Error('Unsafe or duplicate test input path');
    seen.add(item.file);
    let file=source.directory;
    for(const part of parts) {file=path.join(file,part);if(fs.lstatSync(file).isSymbolicLink())throw Error('Test input links are forbidden');}
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.nlink!==1||stat.size>8388608||hash(fs.readFileSync(file))!==item.sha256) throw Error('Test input hash mismatch; review the fixed-version plan before execution');
  }
  const entrySha256 = plan.command
    ? plan.files.find(({ file }) => file === plan.command.entry)?.sha256
    : plan.scriptSha256;
  if (!entrySha256) throw Error('The approved test plan must bind its entry.');
  return {plan,sourceDirectory:source.directory,planSha256:hash(Buffer.from(JSON.stringify(plan))),entrySha256};
}

function testBinding(selection, integrityAfter) {
  const { plan, planSha256, sourceDirectory, entrySha256 } = selection;
  return {
    planId: plan.id, planSha256, coverage: plan.coverage, files: plan.files,
    scriptSha256: entrySha256, sourceDirectory, integrityAfter,
    ...(plan.command ? { command: plan.command } : {}),
  };
}

function saveRecord(root, result) {
  const recordPath = path.join(root, result.artifactRef + '.record.json');
  const bytes = Buffer.from(JSON.stringify(result));
  fs.writeFileSync(recordPath, bytes, { flag: 'wx', mode: 0o400 });
  const { stdout, stderr, ...metadata } = result;
  return { ...metadata, stdoutPreview: stdout.slice(0, 2000), stderrPreview: stderr.slice(0, 2000),
    previewLimitCharacters: 2000, recordPath, recordSha256: hash(bytes) };
}

async function runProjectPlan({ context, selection, signal, onTestAdmission, env: runtimeEnv = process.env, runIsolated = isolatedProject }) {
  const { policy } = context.executionPolicy;
  if (runtimeEnv.BUG_RCA_LOCAL_PROJECT !== '1' || policy.enforcement !== 'enforced' || policy.constraints.length)
    throw Error('Project plans require the isolated local-process backend and its fixed isolation policy.');
  const { plan, sourceDirectory, entrySha256 } = selection;
  const command = plan.command;
  const { evidenceDirectory: root } = context;
  const env = { PATH: runtimeEnv.PATH ?? process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const readEntry = () => {
    assertFixedTracked(sourceDirectory, env, plan.baseSha);
    if (selectedPlan(context, plan.id).planSha256 !== selection.planSha256)
      throw Error('Project test plan changed.');
    const entry = pinnedFile(sourceDirectory, env, command.entry, 262144);
    if (hash(entry.contents) !== entrySha256) throw Error('Project test entry changed.');
    return entry;
  };
  const startedAt = Date.now();
  const limit = Math.min(command.timeoutMs, policy.maxCheckMs, context.deadline - startedAt);
  if (limit <= 0) throw Error('Analysis expired before project execution.');
  const { file, contents } = readEntry();
  const result = await runIsolated(command, {
    cwd: sourceDirectory, signal, timeoutMs: Math.min(limit, context.deadline - Date.now()),
    beforeRun: () => {
      readEntry();
      if (signal?.aborted || Date.now() >= context.deadline) throw Error('Analysis expired before project execution.');
      onTestAdmission?.();
    },
  });
  let integrity = 'unchanged';
  try { readEntry(); } catch { integrity = 'changed'; }
  const artifactRef = 'check-' + crypto.randomUUID();
  const archivedSourcePath = path.join(root, artifactRef + '.source.txt');
  fs.writeFileSync(archivedSourcePath, contents, { flag: 'wx', mode: 0o400 });
  return saveRecord(root, {
    schemaVersion: 1, artifactRef, analysisId: context.analysisId, invocationId: context.invocationId,
    policyRef: context.executionPolicy.policyRef, policySha256: context.executionPolicy.sha256,
    sourceVersions: context.repoVersions, testSelection: testBinding(selection, integrity),
    script: { originalPath: file, archivedSourcePath, sha256: entrySha256, bytes: contents.length,
      postExecutionIntegrity: integrity === 'unchanged' ? 'unchanged' : 'changed_or_unsafe' },
    runtime: { executable: result.interpreter, version: result.version, argv: [command.entry, ...command.args],
      commit: plan.baseSha, isolation: 'bubblewrap', platform: process.platform, arch: process.arch },
    startedAt: new Date(startedAt).toISOString(), finishedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt, effectiveTimeoutMs: limit, requestedTimeoutMs: command.timeoutMs,
    exitCode: result.exitCode, signal: result.signal ?? null, stopReason: result.stopped ?? null,
    spawnError: result.stopped === 'spawn_failed' ? 'spawn_failed' : null,
    stdout: result.stdout ?? '', stderr: result.stderr ?? '', outputBytes: result.outputBytes,
    outputTruncated: result.stopped === 'output_limit',
    executionMode: policy.enforcement, unverifiedConstraints: policy,
    limitations: ['Coverage is operator-declared. Assess exit status alongside structured observations.'],
  });
}
async function handle({directory,context,name,args,onTestAdmission,signal,env: runtimeEnv,runIsolated}) {
  if (!isExecutionPolicySnapshot(context.executionPolicy))
    throw Error('Invalid execution policy snapshot; configure the operator policy');
  const { policy } = context.executionPolicy;
  let selection;
  if(name==='check_test_selection' || name==='run_tests') {
    if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>k!=='planId')||typeof args.planId!=='string') throw Error('Provide only an operator test plan ID');
    if(!Number.isSafeInteger(context.deadline)||Date.now()>=context.deadline||fs.existsSync(directory+'.cancel')) throw Error('Analysis expired or cancelled');
    selection=selectedPlan(context,args.planId);
    if(name==='check_test_selection') return testBinding(selection, undefined);
    directorySafe(context.evidenceDirectory);
    if (signal?.aborted) throw Error('Analysis cancelled; no test executed');
    if (selection.plan.command) return runProjectPlan({ context, selection, signal, onTestAdmission, env: runtimeEnv, runIsolated });
    if(policy.enforcement==='enforced') throw Error('run_tests does not provide OS capability isolation for enforced policies; configure an enforcing runner');
    onTestAdmission?.();
    const scriptPath=path.join(context.evidenceDirectory,'approved-test-'+crypto.randomUUID()+'.cjs');
    fs.writeFileSync(scriptPath,selection.plan.script,{flag:'wx',mode:0o400});
    args={scriptPath,timeoutMs:policy.maxCheckMs};
  } else {
    if(name!=='run_check') throw Error('Unknown execution evidence tool');
    if(policy.testSelection) throw Error('Scoped tests require run_tests with an operator-approved plan; arbitrary run_check scripts are disabled');
  }
  if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>!['scriptPath','timeoutMs'].includes(k))||typeof args.scriptPath!=='string'||!Number.isSafeInteger(args.timeoutMs)||args.timeoutMs<1||args.timeoutMs>600000)
    throw Error('Provide scriptPath and timeoutMs (1..600000), without command or environment overrides');
  const root=context.evidenceDirectory;
  directorySafe(root);
  if (policy.enforcement === 'enforced' && policy.constraints.length > 0)
    throw Error('run_check cannot enforce operator constraints; configure an enforcing runner or revise the operator policy. No check was executed');
  if(!Number.isSafeInteger(context.deadline)||Date.now()>=context.deadline||fs.existsSync(directory+'.cancel'))throw Error('Analysis expired or cancelled; no check executed');
  if(args.timeoutMs>policy.maxCheckMs)throw Error('Check timeout exceeds execution policy maxCheckMs');
  const script=path.isAbsolute(args.scriptPath)?args.scriptPath:path.join(root,args.scriptPath);
  if(path.dirname(script)!==root||!/^[-A-Za-z0-9_]+\.(?:js|cjs)$/.test(path.basename(script)))throw Error('Script must be a flat .js/.cjs file in this run evidence directory');
  const stat=fs.lstatSync(script);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>262144)throw Error('Unsafe script; require an ordinary single-link file at most 256KiB');
  const fd=fs.openSync(script,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  let content;
  try {const opened=fs.fstatSync(fd);if(opened.ino!==stat.ino||opened.dev!==stat.dev||opened.nlink!==1)throw Error('Script changed during capture');content=fs.readFileSync(fd);} finally{fs.closeSync(fd);}
  if(content.length>262144)throw Error('Script grew beyond size limit');
  const id=crypto.randomUUID(),folder=path.join(root,'check-'+id);
  fs.mkdirSync(folder,{mode:0o700});
  const snapshot=path.join(root,'check-'+id+'.script'+path.extname(script));
  fs.writeFileSync(snapshot,content,{flag:'wx',mode:0o400});
  fs.mkdirSync(path.join(folder,'tmp'),{mode:0o700});
  const env={TMPDIR:path.join(folder,'tmp'),TEMP:path.join(folder,'tmp'),TMP:path.join(folder,'tmp')};
  if(process.platform==='win32')for(const key of ['SystemRoot','WINDIR'])if(process.env[key])env[key]=process.env[key];
  const startedAt=Date.now(),limit=Math.min(args.timeoutMs,context.deadline-startedAt),maxOutputBytes=262144;
  if(limit<=0||fs.existsSync(directory+'.cancel'))throw Error('Analysis expired or cancelled before process startup; no check executed');
  let stdout=Buffer.alloc(0),stderr=Buffer.alloc(0),outputBytes=0,stopReason=null,spawnError=null;
  const nodeArgs=selection?['--permission','--allow-fs-read='+selection.sourceDirectory,'--allow-fs-read='+root,'--allow-fs-write='+root,snapshot,selection.sourceDirectory]:['--permission','--allow-fs-read=*','--allow-fs-write=*',snapshot];
  // Stay in the invocation process group so host cancellation also owns this
  // process. Node permission mode denies ordinary child-process/worker APIs.
  const executable = context.codexSubscription ? '/usr/local/bin/codex' : process.execPath;
  const argv = context.codexSubscription
    ? ['sandbox', '--', process.execPath, ...nodeArgs]
    : nodeArgs;
  if (context.codexSubscription) env.CODEX_HOME = '/run/bug-rca-codex';
  const child=cp.spawn(executable,argv,{cwd:root,env,stdio:['ignore','pipe','pipe'],windowsHide:true,detached:false});
  const stop=reason=>{
    if(stopReason)return;stopReason=reason;
    child.kill('SIGKILL');
  };
  const collect=(which,b)=>{const allowed=Math.max(0,maxOutputBytes-outputBytes);const piece=b.subarray(0,allowed);if(which==='stdout')stdout=Buffer.concat([stdout,piece]);else stderr=Buffer.concat([stderr,piece]);outputBytes+=b.length;if(outputBytes>maxOutputBytes)stop('output_limit');};
  child.stdout.on('data',b=>collect('stdout',b));child.stderr.on('data',b=>collect('stderr',b));
  const timer=setTimeout(()=>stop(Date.now()>=context.deadline?'deadline':'timeout'),Math.max(1,limit));
  const cancel=setInterval(()=>{if(fs.existsSync(directory+'.cancel'))stop('cancelled');},25);
  const cancelExecution = () => stop('cancelled');
  signal?.addEventListener('abort', cancelExecution, { once: true });
  if (signal?.aborted) cancelExecution();
  const outcome=await new Promise(resolve=>{child.on('error',e=>{spawnError=e.code||'spawn_failed';});child.on('close',(exitCode,signal)=>resolve({exitCode,signal}));});
  signal?.removeEventListener('abort', cancelExecution);
  clearTimeout(timer);clearInterval(cancel);
  let postExecutionIntegrity='changed_or_unsafe';
  try {const s=fs.lstatSync(snapshot);if(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&hash(fs.readFileSync(snapshot))===hash(content))postExecutionIntegrity='unchanged';}catch{}
  const archivedSourcePath=path.join(root,'check-'+id+'.source'+path.extname(script));
  fs.writeFileSync(archivedSourcePath,content,{flag:'wx',mode:0o400});
  let testSelection=null;
  if(selection) {
    let integrityAfter='unchanged';
    try {if(selectedPlan(context,selection.plan.id).planSha256!==selection.planSha256) integrityAfter='changed';}catch{integrityAfter='changed';}
    testSelection=testBinding(selection, integrityAfter);
  }
  const result={testSelection,schemaVersion:1,artifactRef:'check-'+id,analysisId:context.analysisId,invocationId:context.invocationId,policyRef:context.executionPolicy.policyRef,policySha256:context.executionPolicy.sha256,sourceVersions:context.repoVersions||[],script:{originalPath:script,sha256:hash(content),bytes:content.length,snapshotPath:snapshot,postExecutionIntegrity,archivedSourcePath},runtime:{executable:process.execPath,argv:nodeArgs,node:process.version,platform:process.platform,arch:process.arch,environmentKeys:Object.keys(env)},startedAt:new Date(startedAt).toISOString(),finishedAt:new Date().toISOString(),elapsedMs:Date.now()-startedAt,requestedTimeoutMs:args.timeoutMs,effectiveTimeoutMs:limit,...outcome,stopReason,spawnError,stdout:stdout.toString('utf8'),stderr:stderr.toString('utf8'),outputBytes,outputLimitBytes:maxOutputBytes,outputTruncated:outputBytes>maxOutputBytes,executionMode:policy.enforcement,unverifiedConstraints:policy,limitations:['No OS capability isolation; recorded restrictions remain instructions, not validated compliance','Output and exit status are observations, not proof of assertions or causality','Check remains in the invocation group and only its directly owned child is signalled; Node child-process/worker/addon APIs are disabled, but permission mode is not an OS sandbox against malicious code']};
  return saveRecord(root, result);
}
function readEvidenceFile(file,max) {
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>max)throw Error('Unsafe execution evidence file');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  try{
    const opened=fs.fstatSync(fd);
    if(opened.ino!==stat.ino||opened.dev!==stat.dev||opened.nlink!==1)throw Error('Execution evidence changed during read');
    const bytes=fs.readFileSync(fd);
    if(bytes.length>max)throw Error('Execution evidence size limit exceeded');
    return bytes;
  }finally{fs.closeSync(fd);}
}
function verifyReceiptRecord(
  record,
  {
    analysisId,
    invocationId,
    artifactRef,
    policySnapshot,
    repoVersions,
    plan,
    expectedScriptSha256,
    archivedSourceBytes,
    requireComplete = false,
    requireArchivedSource = false,
  } = {},
) {
  if (!record || typeof record !== 'object' || record.schemaVersion !== 1)
    throw Error('Execution record schemaVersion must be 1');
  if (analysisId !== undefined && record.analysisId !== analysisId)
    throw Error('Execution record scope, policy or source version mismatch');
  if (invocationId !== undefined && record.invocationId !== invocationId)
    throw Error('Execution record scope, policy or source version mismatch');
  if (artifactRef !== undefined && record.artifactRef !== artifactRef)
    throw Error('Execution record scope, policy or source version mismatch');
  if (policySnapshot) {
    if (
      !isExecutionPolicySnapshot(policySnapshot) ||
      record.policyRef !== policySnapshot.policyRef ||
      record.policySha256 !== policySnapshot.sha256 ||
      record.executionMode !== policySnapshot.policy.enforcement ||
      !isDeepStrictEqual(record.unverifiedConstraints, policySnapshot.policy)
    )
      throw Error('Execution record scope, policy or source version mismatch');
  }
  if (
    repoVersions !== undefined &&
    !isDeepStrictEqual(record.sourceVersions, repoVersions)
  )
    throw Error('Execution record scope, policy or source version mismatch');
  const script = record.script;
  if (
    !script ||
    typeof script.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(script.sha256) ||
    !Number.isSafeInteger(script.bytes) ||
    script.bytes < 0 ||
    script.bytes > 262144 ||
    !['unchanged', 'changed_or_unsafe'].includes(script.postExecutionIntegrity)
  )
    throw Error('Invalid execution source binding');
  if (expectedScriptSha256 && script.sha256 !== expectedScriptSha256)
    throw Error('Approved test plan execution audit mismatch');
  if (archivedSourceBytes !== undefined) {
    if (
      archivedSourceBytes.length !== script.bytes ||
      hash(archivedSourceBytes) !== script.sha256
    )
      throw Error('Archived executed source hash mismatch');
  } else if (requireArchivedSource) {
    throw Error('Missing archived executed source');
  }
  if (plan) {
    const command = plan.command;
    const planEntrySha = command
      ? plan.files?.find((item) => item.file === command.entry)?.sha256
      : plan.scriptSha256;
    if (
      !record.testSelection ||
      record.testSelection.planId !== plan.id ||
      record.testSelection.integrityAfter !== 'unchanged' ||
      script.postExecutionIntegrity !== 'unchanged' ||
      (planEntrySha &&
        (script.sha256 !== planEntrySha ||
          record.testSelection.scriptSha256 !== planEntrySha))
    )
      throw Error('Approved test plan execution audit mismatch');
    if (
      plan.coverage &&
      !isDeepStrictEqual(record.testSelection.coverage, plan.coverage)
    )
      throw Error('Approved test plan coverage mismatch');
    if (
      plan.files &&
      !isDeepStrictEqual(record.testSelection.files, plan.files)
    )
      throw Error('Approved test plan file inventory mismatch');
    if (command) {
      if (
        record.runtime?.executable !== command.executable ||
        record.runtime.commit !== plan.baseSha ||
        record.runtime.isolation !== 'bubblewrap' ||
        !isDeepStrictEqual(record.runtime.argv, [
          command.entry,
          ...command.args,
        ]) ||
        !/^(?:Python )?v?\d+\.\d+\.\d+[a-z0-9.+-]*$/i.test(
          record.runtime.version ?? '',
        )
      )
        throw Error(
          'Project interpreter does not match the approved test plan.',
        );
    } else if (
      !Array.isArray(record.runtime?.argv) ||
      !record.runtime.argv.includes('--permission')
    ) {
      throw Error('Node execution record lacks --permission runtime flag');
    }
  }
  if (typeof record.stdout !== 'string' || typeof record.stderr !== 'string')
    throw Error('Invalid execution record output');
  if (requireComplete) {
    if (
      record.exitCode !== 0 ||
      record.signal !== null ||
      record.stopReason !== null ||
      record.spawnError !== null ||
      record.outputTruncated !== false
    )
      throw Error('Execution record did not complete cleanly');
  }
  return record;
}

function readRecord({context,ref,includeOutput=false}) {
  if(!ref||typeof ref!=='object'||typeof ref.artifactRef!=='string'||!/^check-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ref.artifactRef)||typeof ref.recordSha256!=='string'||! /^[a-f0-9]{64}$/.test(ref.recordSha256))
    throw Error('Invalid execution record reference');
  const root=context.evidenceDirectory;
  directorySafe(root);
  const recordPath=path.join(root,ref.artifactRef+'.record.json');
  if(ref.recordPath!==recordPath)throw Error('Execution record path is outside this run binding');
  const bytes=readEvidenceFile(recordPath,2097152);
  if(hash(bytes)!==ref.recordSha256)throw Error('Execution record hash mismatch');
  const record=JSON.parse(bytes.toString('utf8'));
  const snapshot = context.executionPolicy;
  const selected = snapshot?.policy?.testSelection
    ? selectedPlan(context, record.testSelection?.planId) : undefined;
  const command = selected?.plan.command;
  const script=record.script;
  const originalValid = script && typeof script.originalPath === 'string' &&
    (command
      ? script.originalPath === path.join(selected.sourceDirectory, command.entry)
      : path.dirname(script.originalPath) === root &&
        /^[-A-Za-z0-9_]+\.(?:js|cjs)$/.test(path.basename(script.originalPath)));
  if(!originalValid)
    throw Error('Invalid execution source binding');
  const extension=command ? '.txt' : path.extname(script.originalPath);
  const archivePath=path.join(root,ref.artifactRef+'.source'+extension);
  const snapshotPath=command ? undefined : path.join(root,ref.artifactRef+'.script'+extension);
  if(script.archivedSourcePath!==archivePath||script.snapshotPath!==snapshotPath)throw Error('Execution script paths do not match record reference');
  const source=readEvidenceFile(archivePath,262144);
  verifyReceiptRecord(record, {
    analysisId: context.analysisId,
    invocationId: context.invocationId,
    artifactRef: ref.artifactRef,
    policySnapshot: snapshot,
    repoVersions: context.repoVersions || [],
    plan: selected?.plan,
    expectedScriptSha256: selected?.entrySha256,
    archivedSourceBytes: source,
    requireArchivedSource: true,
  });
  if(snapshotPath && script.postExecutionIntegrity==='unchanged'&&hash(readEvidenceFile(snapshotPath,262144))!==script.sha256)throw Error('Execution snapshot changed after capture');
  if(selected) {
    if(!isDeepStrictEqual(record.testSelection,testBinding(selected, 'unchanged')))
      throw Error('Approved test plan execution audit mismatch');
  } else if(record.testSelection) throw Error('Unexpected scoped test execution record');
  const {stdout,stderr,...metadata}=record;
  if (includeOutput) return {...metadata,stdout,stderr,recordPath,recordSha256:ref.recordSha256};
  return {...metadata,recordPath,recordSha256:ref.recordSha256};
}
function recordInventory(context) {
  const records = [];
  const issues = [];
  let files;
  try {
    directorySafe(context.evidenceDirectory);
    files = fs.readdirSync(context.evidenceDirectory)
      .filter(file => file.startsWith('check-') && file.endsWith('.record.json')).sort();
  } catch {
    return { available: false, complete: false, count: 0, records, issues: ['Evidence directory unavailable'] };
  }
  for (const file of files) {
    try {
      const recordPath = path.join(context.evidenceDirectory, file);
      const bytes = readEvidenceFile(recordPath, 2097152);
      const record = readRecord({ context, ref: {
        artifactRef: file.slice(0, -'.record.json'.length),
        recordPath, recordSha256: hash(bytes),
      } });
      records.push({
        artifactRef: record.artifactRef,
        recordFile: file,
        recordSha256: record.recordSha256,
        scriptFile: path.basename(record.script.archivedSourcePath),
        scriptSha256: record.script.sha256,
        exitCode: record.exitCode,
        signal: record.signal,
        stopReason: record.stopReason,
        outputTruncated: record.outputTruncated,
      });
    } catch {
      issues.push(file);
    }
  }
  return { available: true, complete: issues.length === 0, count: records.length, records, issues };
}

function renderExecutionReceipts(records) {
  const receipts = Array.from(new Map(records.map(record => [record.artifactRef, record])).values())
    .sort((left, right) => left.artifactRef.localeCompare(right.artifactRef));
  const zero = receipts.filter(record => record.exitCode === 0).length;
  const nonzero = receipts.filter(record => Number.isInteger(record.exitCode) && record.exitCode !== 0).length;
  const withoutExitCode = receipts.length - zero - nonzero;
  const header = [
    '# Execution Receipt Index (Host-Generated)',
    '',
    `${receipts.length} execution receipts verified against native tool calls in this run (${zero} exit 0, ${nonzero} nonzero, ${withoutExitCode} without exit code).`,
    '',
    'Exit codes record process outcomes. Determining whether assertions are valid or whether the defect was reproduced requires inspecting the corresponding script and output.',
  ];
  if (receipts.length === 0) return header.join('\n') + '\n';
  return [
    ...header,
    '',
    '| Receipt ID | Exit Code | Signal | Stop Reason | Truncated |',
    '|---|---:|---|---|---|',
    ...receipts.map(record => {
      const signal = /^SIG[A-Z0-9]+$/.test(record.signal ?? '') ? record.signal : '—';
      const stop = ['timeout', 'deadline', 'cancelled'].includes(record.stopReason) ? record.stopReason : '—';
      return `| \`${record.artifactRef}\` | ${Number.isInteger(record.exitCode) ? record.exitCode : '—'} | ${signal} | ${stop} | ${record.outputTruncated ? 'yes' : 'no'} |`;
    }),
    '',
  ].join('\n');
}
const scopedMcpTools = new Set([
  'get_context',
  'inspect_reference',
  'check_test_selection',
  'run_tests',
  'get_review_evidence',
  'submit_evidence_review',
].map(name => 'mcp__rca_context__' + name));
const scopedCollaborationTools = new Set([
  'Agent',
  'Task',
  'SendMessage',
  'TeamCreate',
  'TeamDelete',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'TaskStop',
  'TaskOutput',
  'ListAgents',
  'TodoWrite',
]);
const codexCollaborationTools = new Set([
  'spawnAgent', 'sendInput', 'resumeAgent', 'wait', 'closeAgent',
]);

function nativeCollaborationProvider(name, input) {
  if (input != null && (
    typeof input !== 'object' || Array.isArray(input) ||
    ['command', 'file_path', 'path', 'url', 'query'].some(key => Object.hasOwn(input, key))
  ))
    return;
  if (scopedCollaborationTools.has(name)) return 'claude';
  if (codexCollaborationTools.has(name) &&
      typeof input?.senderThreadId === 'string' && Array.isArray(input.receiverThreadIds))
    return 'codex';
  if (/^(Start|Interact with|Interrupt|Complete) subagent /.test(name ?? '') &&
      typeof input?.agentThreadId === 'string' && typeof input.agentPath === 'string' &&
      ['started', 'interacted', 'interrupted', 'completed'].includes(input.activityKind))
    return 'codex';
}

function scopedToolDecision(context, directory, name, input) {
  if (!context.executionPolicy?.policy?.testSelection) return { allowed: true };
  if (
    ['Read', 'Grep', 'Glob', 'ToolSearch'].includes(name) ||
    scopedMcpTools.has(name)
  )
    return { allowed: true };
  if (name === 'Write' || name === 'Edit') {
    const file = input?.file_path, root = context.evidenceDirectory;
    if (typeof file === 'string' && path.isAbsolute(file) && path.dirname(file) === root && path.dirname(path.resolve(file)) === root) {
      try {
        directorySafe(root);
      } catch {
        return { allowed: false, reason: 'The run evidence directory is unavailable or unsafe.' };
      }
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1) return { allowed: true };
      } catch (error) {
        if (error.code === 'ENOENT') return { allowed: true };
      }
    }
  } else if (nativeCollaborationProvider(name, input)) {
    return { allowed: true };
  }
  return { allowed: false, reason: 'Use check_test_selection and run_tests with an approved plan. Scoped runs allow Read/Grep/Glob, evidence-file edits, native collaboration and approved RCA MCP tools.' };
}
function auditAcpxScope({ context, directory, calls }) {
  if (!context.executionPolicy?.policy?.testSelection) return { complete: true, checked: 0 };
  for (const call of calls) {
    const decision = scopedToolDecision(context, directory, call.name, call.input);
    const observed = call.observedName === undefined ? decision :
      scopedToolDecision(context, directory, call.observedName, call.observedInput);
    if ((!decision.allowed || !observed.allowed || call.observedRejected || call.permissionRejected) &&
        !['failed', 'cancelled'].includes(call.status))
      throw Error('Unmanaged ACP tool executed or lacked a verified rejection; inspect scoped tool diagnostics');
  }
  return { complete: true, checked: calls.length };
}
module.exports = { tools, handle, readRecord, verifyReceiptRecord, recordInventory, renderExecutionReceipts, isExecutionPolicySnapshot, selectedPlan, nativeCollaborationProvider, scopedToolDecision, auditAcpxScope };
