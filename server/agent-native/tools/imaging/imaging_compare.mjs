import {textReport} from './_timeline_helper.mjs';
import {requireApp} from './_access.mjs';
import {tools as frames} from './_frame_helper.mjs';

const selection={type:'object',required:['studyId','seriesUid'],properties:{studyId:{type:'string'},seriesUid:{type:'string'},index:{type:'integer',minimum:0}}};
const _rawTools =[{
  name:'imaging_compare',
  description:'Compare two reader-selected images for the same patient and retain both source reports and dates. Returns labeled reference and target frames in their original geometry.',
  inputSchema:{type:'object',required:['mrn','reference','target'],properties:{mrn:{type:'string'},reference:selection,target:selection,window:{enum:['auto','Mediastinum','Bone','Lung']}}},
  async run({mrn,reference,target,window='auto'},h) {
    requireApp(h.role,'pacs');
    if(typeof mrn!=='string' || !mrn.trim()) throw Error('Enter an exact MRN');
    const content=[];
    const views=[];
    for(const [label,selected] of [['reference',reference],['target',target]]) {
      if(typeof selected?.studyId!=='string' || !/^[a-zA-Z0-9.-]{1,64}$/.test(selected.studyId) || selected.studyId==='.' || selected.studyId==='..') throw Error('Invalid study ID');
      const detail=await h.api('/api/pacs/studies/'+selected.studyId);
      const exam=detail.study;
      if(exam.patient?.mrn!==mrn || (views.length && exam.patient.id!==views[0].exam.patient.id)) throw Error('Study does not match the selected patient');
      const series=exam?.series.find(s=>s.uid===selected?.seriesUid);
      if(!series) throw Error(label+' series does not belong to the selected patient and study');
      const result=await frames[0].run({studyUid:exam.studyUid,seriesUid:series.uid,index:selected.index,window},h);
      const frame=JSON.parse(result.content[0].text);
      views.push({frame,exam});
      content.push({type:'text',text:JSON.stringify({label,accession:exam.accession,started:exam.started,series:series.description,
        source:'ImagingStudy/'+exam.id,frame,report:textReport(detail.report),addenda:detail.addenda.map(textReport)})},result.content[1]);
    }
    const [a,b]=views;
    if(a.frame.sopUid===b.frame.sopUid) throw Error('Both selections identify the same instance');
    const notes=['Images retain independent pixel geometry and are unregistered.'];
    if(!a.exam.started || !b.exam.started || Date.parse(a.exam.started)>=Date.parse(b.exam.started)) notes.push('Acquisition dates do not establish reference before target.');
    if(!a.frame.view || !b.frame.view) notes.push('Projection missing for at least one frame.');
    else if(a.frame.view!==b.frame.view) notes.push('The documented projections differ.');
    content.unshift({type:'text',text:JSON.stringify({mrn,branch:h.branch,notes})});
    return {content};
  }
}];


const _KEEP_MAP = {"imaging_compare": "imaging_compare"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
