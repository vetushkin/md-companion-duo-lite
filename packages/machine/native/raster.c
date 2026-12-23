/* Portable compiled raster kernels for MD Companion. GPL-3.0-only.
 * These implement the same 8-bit layer buffers and priority rules as the JS renderer.
 * Fixed memory is private to one VDP; no per-scanline VRAM transfer or allocations. */
#include <stdint.h>
#include <stddef.h>
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif
#define WIDTH 2048
#define CELLS 258
#define FRAME_PIXELS 262144
/* Two slots keep a concealed console-sized capture from overwriting the last shown frame. */
static uint32_t frames[2][FRAME_PIXELS] __attribute__((aligned(16)));
#define EXPORT __attribute__((visibility("default")))
static uint8_t vram[65536] __attribute__((aligned(16)));
static uint16_t vsram[64];
static uint8_t layers[3][WIDTH] __attribute__((aligned(16)));
static uint32_t palette[192], covers[256], output[WIDTH];
static uint8_t cover[CELLS];
static int32_t entries[2][CELLS];
EXPORT uint32_t vram_ptr(void){return (uint32_t)(uintptr_t)vram;}
EXPORT uint32_t vsram_ptr(void){return (uint32_t)(uintptr_t)vsram;}
EXPORT uint32_t layer_ptr(int n){return (uint32_t)(uintptr_t)layers[n];}
EXPORT uint32_t palette_ptr(void){return (uint32_t)(uintptr_t)palette;}
EXPORT uint32_t cover_ptr(void){return (uint32_t)(uintptr_t)cover;}
EXPORT uint32_t covers_ptr(void){return (uint32_t)(uintptr_t)covers;}
EXPORT uint32_t output_ptr(void){return (uint32_t)(uintptr_t)output;}
EXPORT uint32_t frame_ptr(int slot){return (uint32_t)(uintptr_t)frames[slot];}
EXPORT int simd_available(void){
#ifdef __wasm_simd128__
 return 1;
#else
 return 0;
#endif
}
EXPORT uint32_t entries_ptr(int n){return (uint32_t)(uintptr_t)entries[n];}
static inline int min(int a,int b){return a<b?a:b;}
static inline int max(int a,int b){return a>b?a:b;}
static inline uint32_t word(int a){return (vram[a&65535]<<8)|vram[(a+1)&65535];}
static inline uint32_t row_bits(uint32_t entry,int fy){
 int at=((entry&2047)<<5)+(((entry&4096)?7-fy:fy)<<2);
 return ((uint32_t)vram[at]<<24)|((uint32_t)vram[at+1]<<16)|((uint32_t)vram[at+2]<<8)|vram[at+3];
}
static inline uint64_t expand(uint32_t bits,uint32_t flags,int flip){
 uint64_t x=bits;
 x=(x|(x<<16))&UINT64_C(0x0000ffff0000ffff);
 x=(x|(x<<8))&UINT64_C(0x00ff00ff00ff00ff);
 x=(x|(x<<4))&UINT64_C(0x0f0f0f0f0f0f0f0f);
 if(!flip)x=__builtin_bswap64(x);
 return x|((uint64_t)flags*UINT64_C(0x0101010101010101));
}
static inline void tile_span(uint8_t *dst,int i,int end,uint32_t entry,int fx,int fy){
 uint32_t flags=((entry>>8)&128)|((entry>>9)&48),bits=row_bits(entry,fy);
 int flip=entry&2048;
 if(fx==0&&end-i==8){uint64_t packed=expand(bits,flags,flip);__builtin_memcpy(dst+i,&packed,8);return;}
 int shift=(flip?fx:7-fx)*4, step=flip?4:-4;
 for(;i<end;i++,shift+=step)dst[i]=flags|((bits>>shift)&15);
}
EXPORT void draw_plane(int dest,int y,int table,int which,int from,int to,int left,int pw,int ph,int hs,int cs){
 uint8_t *dst=layers[dest];int maskx=pw*8-1,masky=ph*8-1;
 int i=from;
 while(i<to){
  int x=i-left,vi=which;
  if(cs)vi+=2*min(19,max(0,x>>4));
  int py=(y+(vsram[vi]&1023))&masky,px=(x-hs)&maskx;
  uint32_t entry=word(table+(((py>>3)*pw+(px>>3))<<1));
  int fx=px&7,end=min(to,i+8-fx);
  if(cs)end=min(end,i+16-(x&15));
  tile_span(dst,i,end,entry,fx,py&7);i=end;
 }
}
/* A source entry with bit 16+ needs a game-specific ROM bank. Return false before
 * writing any pixels in that case, so the existing JS routine handles that span. */
EXPORT int draw_map(int layer,int from,int to,int ox,int first,int fy){
 int start=((ox+from)>>3)-first,last=((ox+to-1)>>3)-first;
 if(from==to)return 1;
 if(start<0||last>=CELLS)return 0;
 for(int j=start;j<=last;j++)if(entries[layer][j]>65535||entries[layer][j]<0)return 0;
 for(int i=from;i<to;){int wx=ox+i,fx=wx&7,end=min(to,i+8-fx);uint32_t entry=entries[layer][(wx>>3)-first];tile_span(layers[layer],i,end,entry,fx,fy);i=end;}
 return 1;
}
static inline int front(uint32_t s,uint32_t a,uint32_t b,int back){
 if((s&0x8f)>128)return s&63;
 if((a&0x8f)>128)return a&63;
 if((b&0x8f)>128)return b&63;
 if(s&15)return s&63;
 if(a&15)return a&63;
 if(b&15)return b&63;
 return back;
}
static inline int shadow(uint32_t s,uint32_t a,uint32_t b,int back){
 int af=(a&0x8f)>128,bf=(b&0x8f)>128,shade=(a|b)&128?0:64;
 int c=af?a:bf?b:(a&15)?a:(b&15)?b:back;
 if((s&15)&&((s&128)||!(af||bf))){if((s&0x3e)==0x3e)shade=s&1?64:shade?0:128;else{c=s;if((s&128)||(s&15)==14)shade=0;}}
 return shade+(c&63);
}
EXPORT void compose(int from,int to,int back,int sh,int use_cover,int ox,int first){
 const uint8_t *a=layers[0],*b=layers[1],*s=layers[2];
 if(!use_cover){
  if(sh){for(int i=from;i<to;i++)output[i]=palette[shadow(s[i],a[i],b[i],back)];}
  else{for(int i=from;i<to;i++)output[i]=palette[front(s[i],a[i],b[i],back)];}
  return;
 }
 for(int i=from;i<to;){int wx=ox+i,end=min(to,i+8-(wx&7));int hide=cover[(wx>>3)-first];
  if(hide){uint32_t c=covers[hide];for(;i<end;i++)output[i]=(s[i]&64)&&(s[i]&15)?palette[s[i]&63]:c;}
  else if(sh){for(;i<end;i++)output[i]=palette[shadow(s[i],a[i],b[i],back)];}
  else{for(;i<end;i++)output[i]=palette[front(s[i],a[i],b[i],back)];}
 }
}

/* Same composition as above, but can write directly into the displayed frame.
 * Normal priority selection is vectorized in blocks of 16 pixels; palette
 * gathering remains scalar (WebAssembly SIMD has no arbitrary integer gather).
 * The shadow/highlight path intentionally remains scalar. */
#ifdef __wasm_simd128__
static inline v128_t opaque(v128_t p) {
 return wasm_i8x16_ne(wasm_v128_and(p,wasm_i8x16_splat(15)),wasm_i8x16_splat(0));
}
static inline v128_t priority(v128_t p) {
 return wasm_u8x16_gt(wasm_v128_and(p,wasm_i8x16_splat((int8_t)143)),wasm_i8x16_splat((int8_t)128));
}
static inline v128_t select_pixel(v128_t p,v128_t under,v128_t mask){
 return wasm_v128_bitselect(p,under,mask);
}
static inline void compose_vector(uint32_t *dst,int i,int back){
 v128_t av=wasm_v128_load(layers[0]+i),bv=wasm_v128_load(layers[1]+i),sv=wasm_v128_load(layers[2]+i);
 v128_t pix=wasm_i8x16_splat(back);
 pix=select_pixel(bv,pix,opaque(bv));pix=select_pixel(av,pix,opaque(av));pix=select_pixel(sv,pix,opaque(sv));
 pix=select_pixel(bv,pix,priority(bv));pix=select_pixel(av,pix,priority(av));pix=select_pixel(sv,pix,priority(sv));
 uint8_t idx[16];wasm_v128_store(idx,wasm_v128_and(pix,wasm_i8x16_splat(63)));
 for(int j=0;j<16;j++)dst[i+j]=palette[idx[j]];
}
#endif
static inline void span_front(uint32_t *dst,int from,int to,int back,int simd){
 int i=from;
#ifdef __wasm_simd128__
 if(simd)for(;i+16<=to;i+=16)compose_vector(dst,i,back);
#else
 (void)simd;
#endif
 for(;i<to;i++)dst[i]=palette[front(layers[2][i],layers[0][i],layers[1][i],back)];
}
EXPORT void compose_experimental(int from,int to,int back,int sh,int use_cover,int ox,int first,int slot,int base,int simd){
 uint32_t *dst=slot<0?output:frames[slot]+base;
 const uint8_t *a=layers[0],*b=layers[1],*s=layers[2];
 if(!use_cover){
  if(sh){for(int i=from;i<to;i++)dst[i]=palette[shadow(s[i],a[i],b[i],back)];}
  else span_front(dst,from,to,back,simd);
  return;
 }
 for(int i=from;i<to;){
  int wx=ox+i,end=min(to,i+8-(wx&7));int hide=cover[(wx>>3)-first];
  while(end<to&&cover[((ox+end)>>3)-first]==hide)end=min(to,end+8);
  if(hide){uint32_t c=covers[hide];for(;i<end;i++)dst[i]=(s[i]&64)&&(s[i]&15)?palette[s[i]&63]:c;}
  else if(sh){for(;i<end;i++)dst[i]=palette[shadow(s[i],a[i],b[i],back)];}
  else{span_front(dst,i,end,back,simd);i=end;}
 }
}

/* Sprite cache and collision buffer are the very same arrays the VDP exposes
 * to its snapshot/restore and the JS fallback. No scanline VRAM copying. */
static uint8_t sat[1024], collision_line[512], sprite_set[80];
static int16_t sprite_entry[80*4], true_y[80];
static int32_t shift_x[80], shift_y[80], sprite_bounds[2];
EXPORT uint32_t sat_ptr(void){return (uint32_t)(uintptr_t)sat;}
EXPORT uint32_t collision_ptr(void){return (uint32_t)(uintptr_t)collision_line;}
EXPORT uint32_t sprite_set_ptr(void){return (uint32_t)(uintptr_t)sprite_set;}
EXPORT uint32_t sprite_entry_ptr(void){return (uint32_t)(uintptr_t)sprite_entry;}
EXPORT uint32_t true_y_ptr(void){return (uint32_t)(uintptr_t)true_y;}
EXPORT uint32_t shift_x_ptr(void){return (uint32_t)(uintptr_t)shift_x;}
EXPORT uint32_t shift_y_ptr(void){return (uint32_t)(uintptr_t)shift_y;}
EXPORT uint32_t sprite_bounds_ptr(void){return (uint32_t)(uintptr_t)sprite_bounds;}
static inline uint32_t sprite_bits(int tile,int cells_v,int row,int col){
 int t=(tile+(col>>3)*cells_v+(row>>3))&2047;
 int at=(t<<5)+((row&7)<<2);
 return ((uint32_t)vram[at]<<24)|((uint32_t)vram[at+1]<<16)|((uint32_t)vram[at+2]<<8)|vram[at+3];
}
/* The screen renderer's list, including moved map HUD entries. Split-panel
 * rows and external art-bank extras use the JS path. mode: 0 plain,
 * 1 ordinary wide, 2 map surroundings, 3 moved entries in console middle. */
EXPORT void draw_sprites(int y,int width,int from,int to,int left,int table,int sat_mask,int unlimited,
 int mode,int picture_height,int has_true_y,int parked_true_y,int parked_map_y,int mask_left,int crop){
 uint8_t *dst=layers[2];
 for(int i=from;i<to;i++)dst[i]=0;
 const int wide=mode!=0,sub=mode==2,in_picture=y>=0&&y<picture_height;
 const int h40=width==320, max_sprites=h40?80:64;
 const int max_per_line=unlimited?max_sprites:(h40?20:16);
 int on_line=0,pixels_left=unlimited?0x7fffffff:width,index=0,saw=0;
 int lo=0x7fffffff,hi=-1;
 for(int n=0;n<max_sprites;n++){
  int at=table+index*8, sa=(index*8)&sat_mask;
  int sy=(((sat[sa]<<8)|sat[sa+1])&511)-128;
  if(has_true_y&&sy==parked_true_y-128)sy=true_y[index]==-32768?0x4000:true_y[index]-128;
  int own=-1,shift=0;
  if(sub||(mode==3&&sprite_set[index]==2)){
   if(sprite_set[index]){
    own=index*4;sy=sprite_entry[own+1];
    if(sprite_set[index]==2&&crop){sy+=shift_y[index];shift=shift_x[index];}
   }else if(sy==parked_map_y-128)sy=0x4000;
  }
  int size=own>=0?sprite_entry[own+2]:sat[sa+2],link=sat[sa+3]&127;
  int cells_h=((size>>2)&3)+1,cells_v=(size&3)+1;
  if(y>=sy&&y<sy+cells_v*8){
   uint32_t attr=own>=0?(uint16_t)sprite_entry[own+3]:word(at+4);
   uint32_t wx=own>=0?(uint16_t)(sprite_entry[own]+shift+128):word(at+6);
   int raw=own>=0?1:wx&511;
   int x0=(int16_t)wx-128;
   if(own<0&&sub&&in_picture&&mask_left>0&&x0>=0&&x0+cells_h*8<=mask_left)goto next;
   if(own<0&&wide&&wx<64&&sy+128<64)goto next;
   if(raw==0&&saw&&(!wide||in_picture))break;
   if(raw!=0&&(own<0||sub))saw=1;
   if(++on_line>max_per_line)break;
   int sx=(wide?(int16_t)wx:raw)-128,row=y-sy,sw=cells_h*8;
   if(attr&4096)row=cells_v*8-1-row;
   int flags=((attr>>8)&128)|((attr>>9)&48)|((own>=0&&sprite_set[index]==2)?64:0);
   lo=min(lo,sx+left);hi=max(hi,sx+left+sw);
   int budget=min(sw,max(0,pixels_left));pixels_left-=budget;
   int start=max(0,from-sx-left),stop=min(budget,to-sx-left);
   int flip=attr&2048;
   for(int k=start;k<stop;){
    int col=flip?sw-1-k:k, end=min(stop,k+(flip?(col&7)+1:8-(col&7)));
    uint32_t bits=sprite_bits(attr&2047,cells_v,row,col);
    int sh=(7-(col&7))*4,step=flip?4:-4;
    for(;k<end;k++,sh+=step){
     int i=sx+k+left,c=(bits>>sh)&15;
     if(c&&!(dst[i]&15))dst[i]=flags|c;
    }
   }
   if(pixels_left<=0)break;
  }
 next:
  if(link==0||link>=max_sprites)break;
  index=link;
 }
 sprite_bounds[0]=lo;sprite_bounds[1]=hi;
}
/* VDP hardware sprite overflow and collision flags, not the wide renderer's
 * relaxed pattern limits. Return status bits and the next line's X state. */
EXPORT int scan_sprite_flags(int y,int h40,int table,int prev){
 int status=0,width=h40?320:256,max_sprites=h40?80:64,max_per_line=h40?20:16;
 int on_line=0,pixels_left=width,index=0,saw=prev,masked=0,last_x=0;
 for(int n=0;n<max_sprites;n++){
  int sa=index*8,sy=(((sat[sa]<<8)|sat[sa+1])&511)-128;
  int size=sat[sa+2],link=sat[sa+3]&127,cells_h=((size>>2)&3)+1,cells_v=(size&3)+1;
  if(y>=sy&&y<sy+cells_v*8){
   if(on_line>=max_per_line){status|=64;break;}on_line++;
   int at=(table+index*8)&65535;uint32_t attr=word(at+4);int raw=word(at+6)&511;
   if(raw==0&&saw)masked=1;
   if(raw!=0){saw=1;last_x=1;}else last_x=0;
   int sw=cells_h*8;
   if(sw>pixels_left)status|=64;
   int dw=min(sw,pixels_left);pixels_left-=dw;
   if(!masked&&dw>0){
    int row=y-sy;if(attr&4096)row=cells_v*8-1-row;
    int flip=attr&2048;
    for(int k=0;k<dw;){
     int col=flip?sw-1-k:k,end=min(dw,k+(flip?(col&7)+1:8-(col&7)));
     uint32_t bits=sprite_bits(attr&2047,cells_v,row,col);
     int sh=(7-(col&7))*4,step=flip?4:-4;
     for(;k<end;k++,sh+=step){
      if((bits>>sh)&15){int bx=(raw+k)&511;if(collision_line[bx])status|=32;else collision_line[bx]=1;}
     }
    }
   }
   if(pixels_left<=0)break;
  }
  if(link==0||link>=max_sprites)break;
  index=link;
 }
 for(int i=0;i<512;i++)collision_line[i]=0;
 return status|((pixels_left==0&&last_x)?1:0);
}
