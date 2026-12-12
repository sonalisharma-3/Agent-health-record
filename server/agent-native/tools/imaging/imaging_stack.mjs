import { tools as frames } from './_frame_helper.mjs';
import { decodeJpeg, encodeJpeg } from '../../../lib/jpeg.mjs';

const _rawTools =[{
  name:'imaging_stack',description:'Review a CT stack in ordered pages of up to 12 slices. Sampling stride is explicit. Reopen an individual index with imaging_frame for measurements.',
  inputSchema:{type:'object',required:['studyUid','seriesUid'],properties:{
    studyUid:{type:'string'},seriesUid:{type:'string'},start:{type:'integer',minimum:0},stride:{type:'integer',minimum:1},
    window:{enum:['Lung','Mediastinum','Bone','auto']}}},
  async run({studyUid,seriesUid,start=0,stride=1,window='Mediastinum'},h) {
    if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(stride)||stride<1) throw Error('Invalid start or stride');
    const cell=256,columns=3,canvasWidth=cell*columns;
    const canvas=new Uint8Array(canvasWidth*cell*4);
    const panels=[];
    let total;
    for(let i=0;i<12;i++) {
      const index=start+i*stride;
      if(total!=null && index>=total) break;
      const {content}=await frames[0].run({studyUid,seriesUid,index,window},h);
      const meta=JSON.parse(content[0].text);
      total=meta.instanceCount;
      const img=decodeJpeg(Buffer.from(content[1].data,'base64'));
      const scale=cell/Math.max(img.width,img.height);
      const w=Math.max(1,Math.round(img.width*scale)),ht=Math.max(1,Math.round(img.height*scale));
      const row=Math.floor(i/columns),column=i%columns;
      const x0=column*cell+Math.floor((cell-w)/2),y0=row*cell+Math.floor((cell-ht)/2);
      for(let y=0;y<ht;y++) for(let x=0;x<w;x++) {
        const src=Math.floor(y*img.height/ht)*img.width+Math.floor(x*img.width/w);
        canvas[(y0+y)*canvasWidth+x0+x]=img.data[src*img.channels];
      }
      panels.push({row,column,index,sopUid:meta.sopUid,source:meta.source,slicePositionMm:meta.slicePositionMm});
    }
    const next=start+panels.length*stride;
    const height=Math.ceil(panels.length/columns)*cell;
    const metadata={studyUid,seriesUid,window,start,stride,instanceCount:total,nextStart:next<total?next:null,
      panels,readingOrder:'Zero-based row and column from upper left. Thumbnails are for navigation. Stride greater than one skips intervening instances.'};
    const image=encodeJpeg({width:canvasWidth,height,data:canvas.subarray(0,canvasWidth*height),channels:1,quality:93});
    return {content:[{type:'text',text:JSON.stringify(metadata)},{type:'image',mimeType:'image/jpeg',data:Buffer.from(image).toString('base64')}]};
  }
}];


const _KEEP_MAP = {"imaging_stack": "imaging_stack"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
