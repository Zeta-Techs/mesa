import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";

test("实际评审页接入本步骤摘要/未决项和复现；只读历史不运行", async () => {
  const bundle=await build({stdin:{contents:`export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Review} from './src/components/WorkspaceReviewView';`,resolveDir:process.cwd(),loader:'tsx'},loader:{'.css':'empty'},bundle:true,write:false,format:'cjs',platform:'node',jsx:'automatic',external:['react','react-dom/client','react/jsx-runtime'],plugins:[{name:'host',setup(b){
    b.onResolve({filter:/^\.\.\/store$/},()=>({path:'store',namespace:'stub'}));
    b.onResolve({filter:/^\.\/ArtifactChecklist$/},()=>({path:'artifacts',namespace:'stub'}));
    b.onResolve({filter:/^\.\/WatchRunReview$/},()=>({path:'watch',namespace:'stub'}));
    b.onResolve({filter:/^\.\/OfficePreviewModal$/},()=>({path:'preview',namespace:'stub'}));
    b.onResolve({filter:/^\.\/ConfirmDialog$/},()=>({path:'confirm',namespace:'stub'}));
    // Vite 专属的 ?worker/?url 导入（monaco/pdfjs 的 worker）：Node 测试里按空资产桩掉
    b.onResolve({filter:/\?(worker|url|raw)$/},()=>({path:'asset',namespace:'stub'}));
    b.onLoad({filter:/.*/,namespace:'stub'},(args)=>({loader:'js',contents:args.path==='asset'?'export default "data:text/javascript,";':args.path==='confirm'?'export const confirmDialog=async()=>true;':args.path==='store'?'export const useAppStore=Object.assign(fn=>fn(globalThis.__reviewStore),{getState:()=>globalThis.__reviewStore});export const selectHiddenProfiles=()=>[];':args.path==='artifacts'?'export const loadArtifactRows=async()=>[];':'export default function Watch(){return null;}'}));
  }}]});
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost',pretendToBeVisual:true});
  const restore:Array<[string,PropertyDescriptor|undefined]>=[];
  for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,localStorage:dom.window.localStorage,sessionStorage:dom.window.sessionStorage,IS_REACT_ACT_ENVIRONMENT:true,DOMMatrix:class{multiplySelf(){return this}preMultiplySelf(){return this}invertSelf(){return this}translateSelf(){return this}scaleSelf(){return this}multiply(){return this}inverse(){return this}},__reviewStore:{setPage(){},setSelectProjectReq(){},setFilePreviewReq(){},setPendingTerminal(){throw new Error('no run expected');},runningScripts:{},terminalRunInputs:[],profiles:[{id:'cx',agent:'codex',name:'我的 Codex',models:['gpt-5'],lastUsedAt:null}]}})){
    restore.push([key,Object.getOwnPropertyDescriptor(globalThis,key)]);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  let reviewOnly=false;
  let canMerge=false;
  let mergedArgs:any=null;
  let skipArgs:any=null;
  const calls:string[]=[];
  const template=PIPELINE_TEMPLATES.find(t=>t.id==='research-paper')!,step=template.steps.find(s=>s.workspaceName==='exp-run')!;
  let activeStep:any=step;
  Object.assign(dom.window,{__TAURI_INTERNALS__:{invoke:async(command:string,args:any)=>{
    calls.push(command);
    if(command==='workspace_diff')return {inWorkspace:true,workspaceId:'w',workspaceName:'exp-run',branch:'ccode/test',reviewOnly,baseBranch:'main',files:[],ahead:canMerge?1:0,totalAdd:0,totalDel:0};
    if(command==='git_status')return {isRepo:true,branch:'ccode/test',ahead:0,behind:0,files:[],totalAdd:0,totalDel:0};
    if(command==='workspace_health')return {conflict:false,uncommitted:false,mainDirty:false,mainOffBase:false,readyToMerge:canMerge,worktreeHead:'a'.repeat(40),ahead:canMerge?1:0,behind:0};
    if(command==='merge_workspace'){mergedArgs=args;canMerge=false;return {merged:true,archived:false,ledgerWritten:true,versionId:'b'.repeat(40),message:'已接收',output:''};}
    if(command==='workspace_review_deliverables')return {token:'frozen-files',workspaceId:'w',projectRoot:'/project',payloadDir:'/frozen/files',files:[{path:'papers/result.pdf',size:12,sha256:'a'.repeat(64),disposition:'copy'}]};
    if(command==='workspace_delivery_skip'){skipArgs=args;return {token:'frozen-files',workspaceId:'w',projectRoot:'/project',payloadDir:'/frozen/files',files:[{path:'papers/result.pdf',size:12,sha256:'a'.repeat(64),disposition:args.skip?'skipped':'copy'},{path:'output/report.pdf',size:20,sha256:'b'.repeat(64),disposition:'copy',required:true}]};}
    if(command==='workspace_unmerged_files')return {merging:false,files:[],staleBase:false};
    if(command==='list_workspaces')return [{id:'w',name:'exp-run',status:'active',repoPath:'/project',worktreePath:'/tree',mergedAt:null}];
    if(command==='read_project_config')return {config:{steps:[activeStep],resources:[]}};
    if(command==='check_citation_health')return {bibFound:true,totalRefs:1,resolved:1,missing:[]};
    if(command==='research_checks_read'){assert.equal(args.path,'/tree');return {items:[{id:'Q-1',kind:'quote_in_source',status:'blocked',title:'[@a] 原文里找不到这段摘录',target:{file:'manuscript/draft.md',line:4},evidence:{quote:'编的句子'}},{id:'REF-a',kind:'citation_resolve',status:'passed',title:'[@a] 在引文库里'},{id:'Q-2',kind:'quote_in_source',status:'needs_human',title:'[@b] 只有摘要'}],files:['cite-quotes.jsonl'],skipped:1};}
    if(command==='workspace_settings')return {run:[],runMode:'nonconcurrent'};
    if(command==='list_human_task_states'||command==='list_dir'||command==='list_skills')return [];
    if(command==='research_get_acceptance')return null;
    if(command==='research_get_run')throw new Error('no run');
    if(command==='read_file_preview'){
      assert.equal(args.root,'/tree');assert.equal(args.requireWithinRoot,true);
      if(args.path.endsWith('.json'))throw new Error('no json');
      return args.path.endsWith('.py')?{text:'print("test")',revision:'script',truncated:false}:{text:'# 实验结果\n## 验收摘要\n- 回答：执行记录齐全\n- 未决问题：独立复算待完成\n- 质量状态：待审\n## 实验\n正文',revision:'report',truncated:false};
    }
    throw new Error(command);
  }}});
  const module={exports:{} as Record<string,any>};new Function('require','module','exports',bundle.outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);
  const{createElement:h,act,createRoot,Review}=module.exports;
  const host=dom.window.document.getElementById('root')!,root=createRoot(host);
  try{
    await act(async()=>root.render(h(Review,{worktreePath:'/tree',onClose(){}})));
    assert.match(host.textContent!,/验收摘要与未决项/);assert.match(host.textContent!,/独立复算待完成/);assert.match(host.textContent!,/基础检查/);
    assert.match(host.textContent!,/复现运行/);assert.match(host.textContent!,/科研验收决定/);
    // 核验清单（2026-11-02）：基础检查行一颗按钮，点开按拦下 / 待你判断 / 通过分组，通过默认收起
    const chip=Array.from(host.querySelectorAll('button')).find(b=>/核验 3 项/.test(b.textContent!)) as HTMLButtonElement;
    assert.equal(chip.textContent,'核验 3 项 · 拦下 1 · 待你判断 1');
    assert.doesNotMatch(host.textContent!,/编的句子/);
    await act(async()=>chip.click());
    const list=host.querySelector('section[aria-label="核验清单"]')!;
    assert.match(list.textContent!,/拦下 1.*原文里找不到这段摘录.*manuscript\/draft.md:4.*「编的句子」/s);
    assert.match(list.textContent!,/待你判断 1/);assert.match(list.textContent!,/通过 1 · 展开/);
    assert.doesNotMatch(list.textContent!,/在引文库里/);
    assert.match(list.textContent!,/另有 1 行核验记录读不懂/);
    // 跨厂商复核（2026-11-02）：只挂在写带引用正文的步骤上；实验运行步不写稿件，不给按钮（正例见 cross-review.test.ts stepHasClaims）
    assert.ok(!Array.from(host.querySelectorAll('button')).some(b=>b.textContent==='请 Codex 复核'));assert.match(list.textContent!,/是否支持论断，仍要你判断/);
    // 2026-10-24：清单默认收成一行摘要（附带文件 · 带回 N / M 项），点开才列
    assert.match(host.textContent!,/附带文件/);assert.match(host.textContent!,/带回 1 \/ 1 项/);
    assert.doesNotMatch(host.textContent!,/papers\/result.pdf/);
    const toggle=host.querySelector('section[aria-label="非 Git 产物评审"] button[aria-expanded]') as HTMLButtonElement;
    await act(async()=>toggle.click());
    assert.match(host.textContent!,/papers\/result.pdf/);
    // 逐个勾掉不带回（2026-10-22）：取消勾选即记成不带回，计数随之变；流程要用的排在前面
    const keep=Array.from(host.querySelectorAll('section[aria-label="非 Git 产物评审"] input[type=checkbox]')).find(b=>!(b as HTMLInputElement).disabled) as HTMLInputElement;
    assert.ok(keep&&keep.checked,'可带回的产物默认勾上');
    await act(async()=>keep.click());
    assert.deepEqual({path:skipArgs.path,skip:skipArgs.skip,token:skipArgs.token},{path:'papers/result.pdf',skip:true,token:'frozen-files'});
    assert.match(host.textContent!,/带回 1 \/ 2 项/);assert.match(host.textContent!,/不带回/);
    // 流程要用的锁定勾上，不给取消
    const boxes=Array.from(host.querySelectorAll('section[aria-label="非 Git 产物评审"] input[type=checkbox]')) as HTMLInputElement[];
    assert.equal(boxes.length,2);assert.ok(boxes[0].checked&&boxes[0].disabled);assert.match(host.textContent!,/流程要用/);
    await act(async()=>keep.click());
    assert.equal(skipArgs.skip,false,'再勾上就是带回');
    // 「只带流程要用的」：其余能勾的一键勾掉
    const only=Array.from(host.querySelectorAll('section[aria-label="非 Git 产物评审"] button')).find(b=>b.textContent==='只带流程要用的') as HTMLButtonElement;
    assert.ok(only,'有可勾掉的中间文件时给一键按钮');
    await act(async()=>only.click());
    assert.deepEqual({path:skipArgs.path,skip:skipArgs.skip},{path:'papers/result.pdf',skip:true});
    assert.ok(!calls.some(c=>['shell_spawn','pty_write','merge_workspace'].includes(c)), '打开评审不会执行代码或保存进项目');
    // 初稿步同时交分析报告：走验收版式，但保存前要确认的论断在「结果」页也点得到；没有初稿的步骤不出
    const writingPanel=()=>host.querySelector('section[aria-label="试写校准与统稿"]');
    assert.equal(writingPanel(),null);
    activeStep={...step,name:'综述初稿',brief:'',skills:['review-writing'],inputs:[],expectedArtifacts:['manuscript/draft.md','analysis/findings.md']};
    await act(async()=>root.render(h(Review,{key:'draft',worktreePath:'/tree',onClose(){}})));
    assert.match(host.textContent!,/科研验收决定/);assert.ok(writingPanel());
    activeStep=step;
    reviewOnly=true;
    await act(async()=>root.render(h(Review,{key:'history',worktreePath:'/history',onClose(){}})));
    assert.doesNotMatch(host.textContent!,/复现运行/);
    reviewOnly=false;canMerge=true;
    await act(async()=>root.render(h(Review,{key:'merge',worktreePath:'/tree',onClose(){}})));
    const merge=Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='保存进项目');
    assert.ok(merge && !merge.disabled);
    await act(async()=>merge.click());
    assert.equal(mergedArgs.expectDeliveryToken,'frozen-files');
    assert.equal(mergedArgs.expectReviewedSha,'a'.repeat(40));
  }finally{await act(async()=>root.unmount());dom.window.close();for(const[key,d]of restore){if(d)Object.defineProperty(globalThis,key,d);else Reflect.deleteProperty(globalThis,key);}}
});

test("打开初稿评审不先闪「无待保存提交」和半截核验数，等健康度与 Mesa 核对到齐再出终态", async () => {
  const bundle=await build({stdin:{contents:`export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Review} from './src/components/WorkspaceReviewView';`,resolveDir:process.cwd(),loader:'tsx'},loader:{'.css':'empty'},bundle:true,write:false,format:'cjs',platform:'node',jsx:'automatic',external:['react','react-dom/client','react/jsx-runtime'],plugins:[{name:'host',setup(b){
    b.onResolve({filter:/^\.\.\/store$/},()=>({path:'store',namespace:'stub'}));
    b.onResolve({filter:/^\.\/ArtifactChecklist$/},()=>({path:'artifacts',namespace:'stub'}));
    b.onResolve({filter:/^\.\/WatchRunReview$/},()=>({path:'watch',namespace:'stub'}));
    b.onResolve({filter:/^\.\/OfficePreviewModal$/},()=>({path:'preview',namespace:'stub'}));
    b.onResolve({filter:/^\.\/ProjectFilePreview$/},()=>({path:'file-preview',namespace:'stub'}));
    b.onResolve({filter:/^\.\/ConfirmDialog$/},()=>({path:'confirm',namespace:'stub'}));
    b.onResolve({filter:/\?(worker|url|raw)$/},()=>({path:'asset',namespace:'stub'}));
    b.onLoad({filter:/.*/,namespace:'stub'},(args)=>({loader:'js',contents:args.path==='asset'?'export default "data:text/javascript,";':args.path==='confirm'?'export const confirmDialog=async()=>true;':args.path==='store'?'export const useAppStore=Object.assign(fn=>fn(globalThis.__reviewStore),{getState:()=>globalThis.__reviewStore});export const selectHiddenProfiles=()=>[];':args.path==='artifacts'?'export const loadArtifactRows=async()=>[{entry:"manuscript/draft.md",files:[{name:"draft.md",path:"/tree/manuscript/draft.md",isDir:false}]}];':'export default function Stub(){return null;}'}));
  }}]});
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost',pretendToBeVisual:true});
  const restore:Array<[string,PropertyDescriptor|undefined]>=[];
  class FakeObserver{observe(){}disconnect(){}unobserve(){}takeRecords(){return[];}}
  for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,localStorage:dom.window.localStorage,sessionStorage:dom.window.sessionStorage,IS_REACT_ACT_ENVIRONMENT:true,IntersectionObserver:FakeObserver,DOMMatrix:class{multiplySelf(){return this}preMultiplySelf(){return this}invertSelf(){return this}translateSelf(){return this}scaleSelf(){return this}multiply(){return this}inverse(){return this}},requestAnimationFrame:(fn:()=>void)=>{fn();return 0;},cancelAnimationFrame:()=>{},__reviewStore:{setPage(){},setSelectProjectReq(){},setFilePreviewReq(){},setPendingTerminal(){},runningScripts:{},terminalRunInputs:[],profiles:[]}})){
    restore.push([key,Object.getOwnPropertyDescriptor(globalThis,key)]);Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const step=PIPELINE_TEMPLATES.flatMap(t=>t.steps).find(s=>s.workspaceName==='draft')!;
  let releaseSlow!:()=>void;
  const slowGate=new Promise<void>(r=>{releaseSlow=r;});
  Object.assign(dom.window,{__TAURI_INTERNALS__:{invoke:async(command:string,args:any)=>{
    if(command==='workspace_diff')return {inWorkspace:true,workspaceId:'w-draft',workspaceName:'draft',branch:'ccode/draft',reviewOnly:false,baseBranch:'master',mergeBase:'abc',files:[{path:'manuscript/draft.md',status:'M',additions:100,deletions:0}],totalAdd:100,totalDel:0,worktreePath:'/tree'};
    if(command==='git_status')return {isRepo:true,branch:'ccode/draft',ahead:0,behind:0,files:[],totalAdd:0,totalDel:0};
    if(command==='workspace_health'){await slowGate;return {conflict:false,uncommitted:false,mainDirty:false,mainOffBase:false,readyToMerge:false,worktreeHead:'a'.repeat(40),ahead:0,behind:0};}
    if(command==='workspace_review_deliverables'){await slowGate;return {token:'frozen',workspaceId:'w-draft',projectRoot:'/project',payloadDir:'/frozen',files:[]};}
    if(command==='workspace_unmerged_files')return {merging:false,files:[],staleBase:false};
    if(command==='list_workspaces')return [{id:'w-draft',name:'draft',status:'active',repoPath:'/project',worktreePath:'/tree',mergedAt:'2026-11-14T08:00:00Z'}];
    if(command==='read_project_config')return {config:{steps:[step],resources:[],artifactDir:'artifacts'}};
    if(command==='check_citation_health')return {bibFound:true,totalRefs:1,resolved:1,missing:[]};
    if(command==='research_checks_read')return {items:[{id:'C-1',kind:'quote',status:'passed',title:'摘录一致'},{id:'C-2',kind:'quote',status:'needs_human',title:'仅摘要'}],files:['cite.jsonl'],skipped:0};
    if(command==='workspace_settings')return {run:[],runMode:'nonconcurrent'};
    if(command==='list_human_task_states'||command==='list_skills')return [];
    if(command==='list_dir'){
      if(String(args.path).endsWith('manuscript'))return [{name:'draft.md',path:'/tree/manuscript/draft.md',isDir:false}];
      return [];
    }
    if(command==='workspace_file_diff')return 'diff --git a/manuscript/draft.md b/manuscript/draft.md\n';
    if(command==='read_research_ledger'){
      if(String(args.path).endsWith('references.bib'))return {text:'@article{Real2024,\n  year={2024}\n}\n',revision:'b1',truncated:false};
      throw new Error('not found');
    }
    if(command==='read_file_preview'){
      if(String(args.path).endsWith('draft.md')){
        await slowGate;
        return {text:'# Intro\nSee [@Ghost2025].\n',revision:'d1',truncated:false};
      }
      throw new Error('not found');
    }
    throw new Error(command);
  }}});
  const module={exports:{} as Record<string,any>};new Function('require','module','exports',bundle.outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);
  const{createElement:h,act,createRoot,Review}=module.exports;
  const host=dom.window.document.getElementById('root')!,root=createRoot(host);
  try{
    await act(async()=>{root.render(h(Review,{worktreePath:'/tree',onClose(){}}));});
    // 慢路（workspace_health 与 loadStepMesaChecks 读 draft.md）尚未返回时：
    // 绝不先闪「无待保存提交」或半截的「核验 2 项 · 待你判断 1」
    assert.doesNotMatch(host.textContent!,/无待保存提交/);
    assert.doesNotMatch(host.textContent!,/核验 2 项/);
    assert.match(host.textContent!,/检查中…/);
    assert.match(host.textContent!,/退回修改…/);
    assert.match(host.textContent!,/稿件/);

    await act(async()=>{releaseSlow();await slowGate;});
    // 慢路返回后一次性显示完整的「已保存进项目」与合并后的「核验 3 项 · 拦下 1 · 待你判断 1」
    assert.match(host.textContent!,/已保存进项目/);
    assert.match(host.textContent!,/核验 3 项 · 拦下 1 · 待你判断 1/);
    assert.match(host.textContent!,/产物 1\/1/);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const[key,d]of restore){if(d)Object.defineProperty(globalThis,key,d);else Reflect.deleteProperty(globalThis,key);}}
});
