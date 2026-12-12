import { requireApp } from './_access.mjs';
import { createHash } from 'node:crypto';
import { decodeJpeg, encodeJpeg } from '../../../lib/jpeg.mjs';
import { detectTissue } from '../../../lib/slide-analysis.mjs';

export const tools=[{
  name:'imaging_fragments',description:'Preview calibrated whole-slide tissue candidates on a tiled overview. Returns level-0 outlines, physical areas, spatial positions and an overview image. Review before annotation.',
  inputSchema:{type:'object',required:['slideId','minAreaMm2'],properties:{slideId:{type:'string'},minAreaMm2:{type:'number',minimum:0}}},
  async run({slideId,minAreaMm2},h) {
    requireApp(h.role,'pathology');
    if (!/^[\w-]{1,128}$/.test(slideId) || !Number.isFinite(minAreaMm2) || minAreaMm2<0) throw Error('Specify slide ID and nonnegative minimum area');
    const source='/pathology/slides/'+slideId;
    const info=await h.api(source+'/info');
    if (!(info.mpp>0)) throw Error('Slide calibration unavailable');
    const level=info.levels.at(-1);
    if (!level || level.tilesAcross*level.tilesDown>1024) throw Error('No suitably sized overview level available');
    const stride=Math.max(1,Math.ceil(Math.max(level.width,level.height)/1400));
    const width=Math.ceil(level.width/stride),height=Math.ceil(level.height/stride);
    const rgb=new Uint8Array(width*height*3);
    let samples=0;
    for (let ty=0;ty<level.tilesDown;ty++) for (let tx=0;tx<level.tilesAcross;tx++) {
      const url=new URL(`${source}/tiles/${level.level}/${tx}_${ty}.jpg`,h.base);
      url.searchParams.set('_branch',h.branch);
      const response=await fetch(url,{headers:{'X-Role':h.role,'X-User-Id':'agent-native:'+h.role},redirect:'error'});
      if (!response.ok) throw Error(`Missing tile at ${tx},${ty}`);
      const tile=decodeJpeg(new Uint8Array(await response.arrayBuffer()));
      const ox=tx*info.tileWidth,oy=ty*info.tileLength;
      for(let y=Math.ceil(oy/stride);y<height && y*stride<oy+Math.min(info.tileLength,tile.height);y++)
        for(let x=Math.ceil(ox/stride);x<width && x*stride<ox+Math.min(info.tileWidth,tile.width);x++) {
          const i=((y*stride-oy)*tile.width+x*stride-ox)*tile.channels;
          for(let c=0;c<3;c++) rgb[(y*width+x)*3+c]=tile.data[i+(tile.channels===1?0:c)];
          samples++;
        }
    }
    if(samples!==width*height) throw Error('Incomplete tile coverage');
    const sx=stride*info.width/level.width,sy=stride*info.height/level.height;
    const pixelArea=sx*sy*(info.mpp/1000)**2;
    const result=detectTissue(rgb,width,height,{minAreaFraction:1/(width*height)});
    const candidates=result.polygons.map(p=>{
      const midY=(p.bbox[1]+p.bbox[3])/2/height;
      return {position:midY<1/3?'top':midY<2/3?'middle':'bottom',areaMm2:p.area*pixelArea,
        points:p.points.map(([x,y])=>[Math.round(x*sx),Math.round(y*sy)])};
    }).filter(p=>p.areaMm2>minAreaMm2).sort((a,b)=>a.points[0][1]-b.points[0][1]);
    for (const c of candidates) {
      c.reviewKey=createHash('sha256').update(JSON.stringify([h.branch,slideId,c.points,c.areaMm2])).digest('hex');
    }
    const meta={source:source+'/info',slideId,branch:h.branch,method:'Otsu optical density and morphological closing on sampled overview',
      calibrationUmPerPixel:info.mpp,level:level.level,stride,minAreaMm2,fragmentCount:candidates.length,candidates,
      qualifyingAreaMm2:candidates.reduce((n,c)=>n+c.areaMm2,0),allDetectedAreaMm2:result.polygons.reduce((n,c)=>n+c.area*pixelArea,0),
      uncertainty:'Approximate segmented area. Faint tissue, folds and debris can split or merge candidates. Algorithm retains up to 500 components of at least four overview pixels. Review level-0 outlines on the source slide.'};
    return {content:[{type:'text',text:JSON.stringify(meta)},{type:'image',mimeType:'image/jpeg',data:Buffer.from(encodeJpeg({width,height,data:rgb})).toString('base64')}]};
  }
}];
