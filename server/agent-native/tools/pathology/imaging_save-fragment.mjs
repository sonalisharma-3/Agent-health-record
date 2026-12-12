import { requireApp } from './_access.mjs';
import { tools as analysis } from './_fragments_helper.mjs';

const pending=new Map();
const _rawTools =[{
  name:'imaging_save_fragment', description:'Save one reviewed tissue outline and its calibrated mask area as a preliminary slide annotation in the practice copy. Supply the reviewed candidate’s key from imaging_fragments.',
  inputSchema:{type:'object',required:['slideId','minAreaMm2','reviewKey'],properties:{slideId:{type:'string'},minAreaMm2:{type:'number',minimum:0},reviewKey:{type:'string',pattern:'^[a-f0-9]{64}$'}}},
  async run(args,h) {
    requireApp(h.role,'pathology',{write:true});
    if (!h.branch || h.branch==='main') throw Error('Select your practice-copy branch to save');
    if (!/^[a-f0-9]{64}$/.test(args.reviewKey)) throw Error('Select a reviewed candidate');
    const key=JSON.stringify([h.branch,h.role,args.slideId,args.reviewKey]);
    if(pending.has(key)) return pending.get(key);
    const write=async()=>{
      const {content}=await analysis[0].run(args,h);
      const result=JSON.parse(content[0].text);
      const candidate=result.candidates.find(c=>c.reviewKey===args.reviewKey);
      if(!candidate) throw Error('Candidate changed or absent. Review a fresh preview.');
      const path='/api/pathology/slides/'+args.slideId+'/annotations';
      const {annotations}=await h.api(path);
      const existing=annotations.find(a=>a.params?.reviewKey===args.reviewKey);
      if(existing) return {source:path,id:existing.id,status:'already saved',annotation:existing};
      const saved=await h.api(path,{method:'POST',body:{kind:'polygon',points:candidate.points,
        areaUm2:candidate.areaMm2*1e6,label:'Reviewed tissue fragment',class:'Tissue',method:result.method,
        params:{reviewKey:args.reviewKey,level:result.level,stride:result.stride,mpp:result.calibrationUmPerPixel,areaMethod:'thresholded component pixel count'}}});
      return {source:path,id:saved.id,status:'saved',annotation:saved};
    };
    const promise=write();
    pending.set(key,promise);
    try{return await promise;}finally{pending.delete(key);}
  }
}];


const _KEEP_MAP = {"imaging_save_fragment": "pathology_save_fragment"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
