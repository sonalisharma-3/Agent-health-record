import { requireApp } from './_access.mjs';
import { parse, pixels, autoWindow, toRGBA, WINDOW_PRESETS } from '../../../../packages/dicom/src/dicom.js';
import { encodeJpeg } from '../../../lib/jpeg.mjs';

const uid = { type: 'string', pattern: '^[0-9]+([.][0-9]+)+$' };
const point = { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 2, maxItems: 2 };

export function measure(data, info, args, ct) {
  const { rowSpacing: dy, columnSpacing: dx, columns, rows } = info;
  if (!args.roi && !args.ruler) return {};
  if (!(dx > 0 && dy > 0)) throw Error('Patient pixel spacing unavailable');
  const checked = p => {
    if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isInteger) || p[0]<0 || p[0]>=columns || p[1]<0 || p[1]>=rows) throw Error('Point outside source pixel grid');
    return p;
  };
  const out = {};
  if (args.ruler) {
    if (args.ruler.length !== 2) throw Error('Ruler needs two points');
    const [a,b] = args.ruler.map(checked);
    out.ruler = { points: [a,b], mm: Math.hypot((a[0]-b[0])*dx,(a[1]-b[1])*dy) };
  }
  if (args.roi) {
    if (!ct || info.samples !== 1) throw Error('HU ROI requires a calibrated CT frame');
    const [x,y] = checked(args.roi);
    const w = Math.max(1, Math.round(10/dx)), h = Math.max(1, Math.round(10/dy));
    const left = x-Math.floor(w/2), top = y-Math.floor(h/2);
    checked([left,top]); checked([left+w-1,top+h-1]);
    let sum = 0;
    for (let j=top;j<top+h;j++) for (let i=left;i<left+w;i++) sum += data[j*columns+i]*info.slope+info.intercept;
    out.roi = { left, top, width:w, height:h, areaMm2:w*h*dx*dy, meanHU:sum/(w*h) };
  }
  return out;
}

const _rawTools = [{
  name:'imaging_frame', description:'View a PACS instance as an MCP image with original pixel coordinates, slice location, lung or mediastinal window, optional ruler and 10 mm square CT ROI. Index orders instances by DICOM instance number.',
  inputSchema:{type:'object', required:['studyUid','seriesUid'], properties:{studyUid:uid,seriesUid:uid,index:{type:'integer',minimum:0},window:{enum:['auto','Lung','Mediastinum','Bone']},roi:point,ruler:{type:'array',items:point,minItems:2,maxItems:2}}},
  async run(args,h) {
    requireApp(h.role,'pacs');
    const { studyUid,seriesUid,index=0,window='auto' } = args;
    if (![studyUid,seriesUid].every(v=>typeof v==='string' && /^\d+(\.\d+)+$/.test(v) && v.length<=64)) throw Error('Invalid study or series UID');
    if (!['auto','Lung','Mediastinum','Bone'].includes(window)) throw Error('Unknown window');
    const list = await h.api(`/dicom-web/studies/${studyUid}/series/${seriesUid}/instances`);
    list.sort((a,b)=>Number(a['00200013']?.Value?.[0])-Number(b['00200013']?.Value?.[0]));
    if (!Number.isInteger(index) || !list[index]) throw Error(`Choose instance index 0 through ${list.length-1}`);
    const sopUid = list[index]['00080018'].Value[0];
    const url = new URL('/dicom-web/wado',h.base);
    url.search = new URLSearchParams({requestType:'WADO',studyUID:studyUid,seriesUID:seriesUid,objectUID:sopUid,contentType:'application/dicom',_branch:h.branch});
    // h.api decodes response bytes as text. Retrieve the same local WADO resource in binary.
    const response = await fetch(url,{headers:{'X-Role':h.role,'X-User-Id':'agent-native:'+h.role},redirect:'error'});
    if (!response.ok) throw Error(`WADO retrieval failed (${response.status})`);
    const file = parse(new Uint8Array(await response.arrayBuffer()));
    if ((file.num('NumberOfFrames') || 1)!==1) throw Error('Multi-frame object requires PACS viewer');
    const position = file.nums('ImagePositionPatient');
    const meta = { source:url.pathname+url.search, studyUid,seriesUid,sopUid,index,instanceCount:list.length,
      instanceNumber:file.num('InstanceNumber'),width:file.num('Columns'),height:file.num('Rows'),positionPatient:position,
      orientationPatient:file.nums('ImageOrientationPatient'),slicePositionMm:file.num('SliceLocation') ?? position[2] ?? null,
      view:file.str('ViewPosition') || null, pixelSpacingMm:file.nums('PixelSpacing'), coordinates:'Source pixels from upper left, [x,y]' };
    let jpeg;
    if (file.transferSyntax==='1.2.840.10008.1.2.4.50') {
      if (window!=='auto' || args.roi) throw Error('Archived JPEG supports native display only');
      jpeg = Buffer.concat(file.get('PixelData').fragments);
      if(args.ruler) Object.assign(meta,measure(null,{rows:meta.height,columns:meta.width,rowSpacing:meta.pixelSpacingMm[0],columnSpacing:meta.pixelSpacingMm[1]},args,false));
      meta.display='Archived JPEG, native presentation';
    } else {
      const info = pixels(file), data = info.frame(0);
      if (info.samples!==1) throw Error('Use PACS for this color object');
      const settings = window==='auto' ? autoWindow(data,info) : WINDOW_PRESETS[window];
      Object.assign(meta,{window:settings},measure(data,{...info,rowSpacing:meta.pixelSpacingMm[0],columnSpacing:meta.pixelSpacingMm[1]},args,
        file.str('Modality')==='CT' && file.num('RescaleSlope')!=null && file.num('RescaleIntercept')!=null && (!file.str('RescaleType') || file.str('RescaleType')==='HU')));
      const rgba = toRGBA(data,info,settings);
      const gray = new Uint8Array(data.length);
      for(let i=0;i<gray.length;i++) gray[i]=rgba[4*i];
      jpeg = encodeJpeg({width:info.columns,height:info.rows,channels:1,data:gray,quality:94});
    }
    return {content:[{type:'text',text:JSON.stringify(meta)},{type:'image',mimeType:'image/jpeg',data:Buffer.from(jpeg).toString('base64')}]};
  }
}];


const _KEEP_MAP = {"imaging_frame": "imaging_frame"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
