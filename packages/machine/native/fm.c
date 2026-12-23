/* Integer YM2612 operator/channel mixer, corresponding to ym2612.ts.
 * Envelope, oscillator, register writes, timers and bus scheduling remain in JS.
 * GPL-3.0-only. No platform-specific floating-point tables: populated from the TS tables. */
#include <stdint.h>
#include <stddef.h>
#define EXPORT __attribute__((visibility("default")))
static int32_t ops[6][24], channels[7][6], output[2];
static uint16_t sin_att[512];
static int16_t pow_table[8192];
EXPORT uint32_t op_ptr(int i){return (uint32_t)(uintptr_t)ops[i];}
EXPORT uint32_t ch_ptr(int i){return (uint32_t)(uintptr_t)channels[i];}
EXPORT uint32_t sin_ptr(void){return (uint32_t)(uintptr_t)sin_att;}
EXPORT uint32_t pow_ptr(void){return (uint32_t)(uintptr_t)pow_table;}
EXPORT uint32_t out_ptr(void){return (uint32_t)(uintptr_t)output;}
#define TL ops[0]
#define AM ops[1]
#define PHASE ops[2]
#define INC ops[3]
#define ENV ops[4]
#define INV ops[5]
#define ALG channels[0]
#define FB channels[1]
#define PANL channels[2]
#define PANR channels[3]
#define AMS channels[4]
#define FB0 channels[5]
#define FB1 channels[6]
static inline int op(int n,int mod,int am){
 int p=PHASE[n];PHASE[n]=(p+INC[n])&0xfffff;
 int e=ENV[n], att=(INV[n]?((512-e)&1023):e)+TL[n];
 if(AM[n])att+=am;
 if(att>=832)return 0;
 int ph=(p>>10)+mod,v=pow_table[sin_att[ph&511]+(att<<2)];
 return ph&512?-v:v;
}
static inline int channel(int ch,int lfo_am){
 int o=ch*4;
 if((ENV[o]&ENV[o+1]&ENV[o+2]&ENV[o+3])==1023&&!(INV[o]|INV[o+1]|INV[o+2]|INV[o+3])){
  FB0[ch]=FB1[ch]=0;return 0;
 }
 static const int shift[4]={8,3,1,0};
 int am=lfo_am>>shift[AMS[ch]],fb=FB[ch];
 int s1=op(o,fb?(FB0[ch]+FB1[ch])>>(10-fb):0,am);
 FB1[ch]=FB0[ch];FB0[ch]=s1;
 int s2,s3,s4,out;
 switch(ALG[ch]){
 case 0:s2=op(o+1,s1>>1,am);s3=op(o+2,s2>>1,am);out=op(o+3,s3>>1,am);break;
 case 1:s2=op(o+1,0,am);s3=op(o+2,(s1+s2)>>1,am);out=op(o+3,s3>>1,am);break;
 case 2:s2=op(o+1,0,am);s3=op(o+2,s2>>1,am);out=op(o+3,(s1+s3)>>1,am);break;
 case 3:s2=op(o+1,s1>>1,am);s3=op(o+2,0,am);out=op(o+3,(s2+s3)>>1,am);break;
 case 4:s2=op(o+1,s1>>1,am);s3=op(o+2,0,am);out=s2+op(o+3,s3>>1,am);break;
 case 5:s2=op(o+1,s1>>1,am);s3=op(o+2,s1>>1,am);s4=op(o+3,s1>>1,am);out=s2+s3+s4;break;
 case 6:s2=op(o+1,s1>>1,am);s3=op(o+2,0,am);s4=op(o+3,0,am);out=s2+s3+s4;break;
 default:s2=op(o+1,0,am);s3=op(o+2,0,am);s4=op(o+3,0,am);out=s1+s2+s3+s4;break;
 }
 return out>8191?8191:out< -8192?-8192:out;
}
EXPORT void mix(int lfo_am,int dac_enable,int dac,int output_mask){
 int left=0,right=0;
 for(int ch=0;ch<6;ch++){
  int use_dac=ch==5&&dac_enable;
  int out=use_dac?(dac-128)*64:channel(ch,lfo_am);
  if(!(output_mask&(1<<(use_dac?6:ch))))continue;
  out&=~31;
  if(PANL[ch])left+=out;
  if(PANR[ch])right+=out;
 }
 output[0]=left;output[1]=right;
}
