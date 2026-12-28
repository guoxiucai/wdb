'use strict';
const {fail}=require('./common');
const SAFE_UIA=new Set(['CONTROL_NOT_FOUND','STALE_CONTROL','PATTERN_UNAVAILABLE']);
const VISUAL_PRECHECK=new Set(['CANCELLED','INVALID_COORDINATE','DESKTOP_UNAVAILABLE','DISPLAY_CHANGED','INVALID_WINDOW','STALE_WINDOW','FOCUS_DENIED','VISUAL_TARGET_MISMATCH','WINDOW_NOT_FOUND']);

function uncertain(backend,e){
 return Object.assign(fail('ACTION_OUTCOME_UNKNOWN',backend+' action may have executed; observe before retrying. '+e.message),{details:{cause:e.code},artifacts:e.artifacts});
}
async function desktopAction(backend,args,invoke){
 if(backend==='uia'){
  let reference=args.reference;
  if(!reference){
   if(!args.window)throw fail('INVALID_ARGUMENT','UIA requires window or reference');
   const {window,name,automationId,controlType}=args;
   const found=await invoke('ui.find',{window,name,automationId,controlType});
   if(!found.count)throw fail('CONTROL_NOT_FOUND','No matching UIA control');
   if(found.count!==1)throw fail('AMBIGUOUS_CONTROL','Multiple UIA controls; refine query');
   reference=found.controls[0].reference;
  }
  const action=({click:'invoke',fill:'value'})[args.action]||args.action||'invoke';
  try{
   const data=await invoke('ui.action',{reference,method:'uia',action,value:args.text??args.value});
   return {...data,backend,needsObservation:true};
  }catch(e){if(SAFE_UIA.has(e.code))throw e;throw uncertain('UIA',e);}
 }
 const {layoutId,x,y}=args.visual||args;
 if(backend!=='visual'||!args.window||!layoutId||!Number.isFinite(x)||!Number.isFinite(y))throw fail('INVALID_ARGUMENT','Visual action needs window, observed x/y and layoutId');
 if(args.action&&args.action!=='click')throw fail('INVALID_ARGUMENT','Visual action supports click; use wdb key/text/touch for other physical input');
 try{
  const data=await invoke('visual.click',{window:args.window,layoutId,x,y});
  return {...data,backend,coordinateSpace:'virtual-desktop-physical',needsObservation:true};
 }catch(e){if(VISUAL_PRECHECK.has(e.code))throw e;throw uncertain('Visual',e);}
}
module.exports={desktopAction,SAFE_UIA};
