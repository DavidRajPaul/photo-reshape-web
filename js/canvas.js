// Software path for browsers without WebGL 2. Keep straight alpha until export.
import { TILE } from './skin.js';

const clamp = (n, max) => Math.max(0, Math.min(n, max));
const table = (fn) => Float32Array.from({length:256}, (_, i) => fn(i / 255));
const red = table(x => clamp((x-.01)/1.02,1)**(1/1.03));
const green = table(x => (x/1.03)**(1/1.045));
const blue = table(x => clamp((x-.02)/1.08,1)**(1/.985));
const sigmoid = x => 1 / (1 + Math.exp(2.2*(.47-x)));
const curve = table(x => 255*(sigmoid(x)-sigmoid(0))/(sigmoid(1)-sigmoid(0)));

export function applyGlow(data, width, height, offsetY, amount, stride=width) {
  // The caller supplies one extra row above and below for sharpening.
  if (!amount) return;
  const source = data.slice();
  for (let y=1; y<data.length/(4*stride)-1; y++) {
    const dy = (offsetY+y-1)/height-.46;
    for (let x=0; x<width; x++) {
      const i = (y*stride+x)*4;
      const r=red[data[i]], g=green[data[i+1]], b=blue[data[i+2]];
      const light = .055*(Math.max(r,g,b)+Math.min(r,g,b));
      const vignette = 1-.23*(2*((x/width-.53)**2+dy*dy))**1.5;
      for (let c=0; c<3; c++) {
        const j=i+c;
        const v=c===0?r:c===1?g:b;
        const detail=source[j]-.25*(source[x?j-4:j]+source[x+1<width?j+4:j]+source[j-stride*4]+source[j+stride*4]);
        const film=curve[Math.round(255*(.89*v+light))]*vignette+(Math.abs(detail)>=5.355 ? .53*detail:0);
        data[j]+=amount*(clamp(film,255)-data[j]);
      }
    }
  }
}

export class CanvasRenderer {
  maxTexture = 8192;
  wide = false;
  constructor(canvas) {
    this.canvas=canvas;
    this.ctx=canvas.getContext('2d');
    if (!this.ctx) throw new Error('Canvas unavailable');
    this.preview=document.createElement('canvas');
  }
  setPhoto(img,w,h) {
    if (w*h>16777216) return false;
    const tmp=document.createElement('canvas');
    tmp.width=w;
    tmp.height=h;
    try {
      const ctx=tmp.getContext('2d');
      ctx.drawImage(img,0,0,w,h);
      this.source=ctx.getImageData(0,0,w,h).data;
      this.width=w;
      this.height=h;
      this.original=false;
      this.buffer=null;
      return true;
    } catch { return false; }
    finally { tmp.width=tmp.height=0; }
  }
  setField(field) { this.field=field; }
  setSkin(skin) {
    this.skin=skin;
    skin.markEdited();
  }
  readTile(tx,ty) {
    const tile=new Uint8ClampedArray(TILE*TILE*4);
    const count=Math.min(TILE,this.width-tx*TILE)*4;
    for(let y=0;y<TILE && ty*TILE+y<this.height;y++) {
      const i=((ty*TILE+y)*this.width+tx*TILE)*4;
      tile.set(this.source.subarray(i,i+count),y*TILE*4);
    }
    return tile;
  }
  sync(original) {
    if (original!==this.original) this.skin.markEdited();
    this.original=original;
    if(this.skin.dirty.size) this.buffer ??= this.source.slice();
    for(const {tx,ty,pixels} of this.skin.takeDirty(original)) {
      const count=Math.min(TILE,this.width-tx*TILE)*4;
      for(let y=0;y<TILE && ty*TILE+y<this.height;y++) {
        this.buffer.set(pixels.subarray(y*TILE*4,y*TILE*4+count),((ty*TILE+y)*this.width+tx*TILE)*4);
      }
    }
  }
  // Render a strip at output resolution. Never filter a previous render.
  raster(w,h,start,rows) {
    const {width,height,field}=this;
    const src=this.buffer||this.source;
    const data=new Uint8ClampedArray(w*(rows+2)*4);
    const warp=!this.original && (field.stroke || field.undoStack.length);
    for(let y=-1;y<=rows;y++) {
      const py=(clamp(start+y,h-1)+.5)*height/h;
      for(let x=0;x<w;x++) {
        const px=(x+.5)*width/w;
        const shift=warp && field.at(px,py);
        const sx=clamp(px-.5+(warp?shift[0]:0),width-1);
        const sy=clamp(py-.5+(warp?shift[1]:0),height-1);
        const a=Math.floor(sx), b=Math.floor(sy);
        const dx=sx-a, dy=sy-b;
        const i=4*(b*width+a), right=a+1<width?4:0, down=b+1<height?4*width:0;
        for(let c=0;c<4;c++) {
          const j=i+c;
          data[((y+1)*w+x)*4+c]=(1-dy)*((1-dx)*src[j]+dx*src[j+right])
            +dy*((1-dx)*src[j+down]+dx*src[j+down+right]);
        }
      }
    }
    if(!this.original) applyGlow(data,w,h,start,this.glow);
    return data.subarray(w*4,(rows+1)*w*4);
  }
  render(view,dpr,original,loupe) {
    this.sync(original);
    const {canvas,ctx,preview,width,height}=this;
    const scale=Math.min(1,1440/Math.max(width,height),view.scale*dpr);
    const w=Math.max(1,Math.round(width*scale)), h=Math.max(1,Math.round(height*scale));
    preview.width=w;
    preview.height=h;
    preview.getContext('2d').putImageData(new ImageData(this.raster(w,h,0,h),w,h),0,0);
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.save();
    ctx.scale(dpr,dpr);
    ctx.drawImage(preview,view.x,view.y,width*view.scale,height*view.scale);
    if(loupe) {
      const {left,top,radius,px,py,zoom}=loupe;
      const s=view.scale*zoom;
      ctx.beginPath();
      ctx.arc(left+radius,top+radius,radius,0,2*Math.PI);
      ctx.clip();
      ctx.drawImage(preview,left+radius-px*s,top+radius-py*s,width*s,height*s);
    }
    ctx.restore();
  }
  *strips(count) {
    this.sync(false);
    const pixels=new Uint8ClampedArray(this.width*count*4);
    for(let y=0;y<this.height;y+=count) {
      const rows=Math.min(count,this.height-y);
      pixels.set(this.raster(this.width,this.height,y,rows));
      for(let i=0;i<rows*this.width*4;i+=4) {
        if(pixels[i+3]<255) for(let c=0;c<3;c++) pixels[i+c]*=pixels[i+3]/255;
      }
      yield {y,rows,pixels};
    }
  }
}
