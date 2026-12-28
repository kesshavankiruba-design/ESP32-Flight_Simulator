import * as THREE from './three.module.js';

const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
const lerp = THREE.MathUtils.lerp;
const smooth = (a,b,v) => { const t=clamp((v-a)/(b-a),0,1); return t*t*(3-2*t); };
function randomSource(seed) { return () => { seed=(Math.imul(seed,1664525)+1013904223)>>>0; return seed/4294967296; }; }
function hash(x,z) {
  let h=(Math.imul(x|0,374761393)+Math.imul(z|0,668265263))|0;
  h=Math.imul(h^(h>>>13),1274126177);
  return ((h^(h>>>16))>>>0)/4294967296;
}
function noise(x,z) {
  const a=Math.floor(x), b=Math.floor(z), u=smooth(0,1,x-a), v=smooth(0,1,z-b);
  return lerp(lerp(hash(a,b),hash(a+1,b),u),lerp(hash(a,b+1),hash(a+1,b+1),u),v);
}

const sunDirection = new THREE.Vector3(-.385,.162,-.91).normalize();

/* ------------------------------------------------------------------ */
/* Rayleigh scattering: one sky function shared by sky, haze and IBL   */
/* ------------------------------------------------------------------ */

const skyGLSL = `
vec3 skylineSky(vec3 d, vec3 sun) {
  float mu = clamp(dot(d, sun), -1.0, 1.0);
  float phaseR = 0.75 * (1.0 + mu * mu);
  float g = 0.76;
  float phaseM = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * mu, 1.5);
  // Longer optical paths near the horizon scatter more light, so it turns pale.
  float air = 1.0 / (max(d.y, 0.0) + 0.14);
  vec3 beta = vec3(0.055, 0.130, 0.320);
  vec3 col = (1.0 - exp(-beta * air)) * phaseR * vec3(0.62, 0.72, 0.90);
  col += vec3(1.0, 0.74, 0.46) * phaseM * 0.010;
  return col;
}`;

// Replace Three's grey fog with wavelength dependent extinction on every lit material.
THREE.ShaderChunk.fog_pars_vertex = `#ifdef USE_FOG
  varying vec3 vHazeRay;
#endif`;
THREE.ShaderChunk.fog_vertex = `#ifdef USE_FOG
  vec4 hazeWorld = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    hazeWorld = instanceMatrix * hazeWorld;
  #endif
  vHazeRay = (modelMatrix * hazeWorld).xyz - cameraPosition;
#endif`;
THREE.ShaderChunk.fog_pars_fragment = `#ifdef USE_FOG
  uniform vec3 fogColor;
  uniform float fogDensity;
  varying vec3 vHazeRay;
  ${skyGLSL}
#endif`;
THREE.ShaderChunk.fog_fragment = `#ifdef USE_FOG
  float hazeDist = length(vHazeRay);
  vec3 hazeDir = vHazeRay / max(hazeDist, 0.001);
  float hazeHeight = max(cameraPosition.y + vHazeRay.y * 0.5, 0.0);
  float hazePath = max(hazeDist - 1400.0, 0.0) * exp(-hazeHeight / 4200.0);
  // Blue is scattered about four times as strongly as red.
  vec3 transmit = exp(-hazePath * vec3(0.000022, 0.000047, 0.000096));
  vec3 sunDir = vec3(${sunDirection.x.toFixed(5)}, ${sunDirection.y.toFixed(5)}, ${sunDirection.z.toFixed(5)});
  vec3 horizonSky = skylineSky(normalize(vec3(hazeDir.x, 0.03, hazeDir.z)), sunDir);
  vec3 airBlue = vec3(0.17, 0.34, 0.66) + vec3(1.0, 0.7, 0.4) * pow(max(dot(hazeDir, sunDir), 0.0), 8.0) * 0.07;
  vec3 airlight = mix(airBlue, horizonSky, smoothstep(14000.0, 34000.0, hazeDist));
  gl_FragColor.rgb = gl_FragColor.rgb * transmit + airlight * (1.0 - transmit);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, horizonSky, smoothstep(30000.0, 45000.0, hazeDist));
#endif`;

export function createAtmosphere(scene,renderer) {
  const skyShader = withDisk => new THREE.ShaderMaterial({
    side:THREE.BackSide, depthWrite:false,
    uniforms:{sun:{value:sunDirection}, disk:{value:withDisk?1:0}},
    vertexShader:`varying vec3 direction;
      void main(){ direction=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader:`uniform vec3 sun; uniform float disk; varying vec3 direction;
      ${skyGLSL}
      void main(){
        vec3 d=normalize(direction);
        vec3 col=skylineSky(normalize(vec3(d.x,max(d.y,0.0),d.z)),sun);
        col+=disk*vec3(30.0,22.0,13.0)*smoothstep(0.99982,0.99993,dot(d,sun));
        // Ground bounce for the underside of the lighting map.
        col=mix(vec3(0.13,0.14,0.09),col,smoothstep(-0.12,0.0,d.y));
        gl_FragColor=vec4(col,1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`});
  const sky=new THREE.Mesh(new THREE.SphereGeometry(48000,48,24),skyShader(true));
  sky.frustumCulled=false; sky.renderOrder=-10; scene.add(sky);

  // Image based lighting: prefilter the same sky so the aircraft reflects what surrounds it.
  const envScene=new THREE.Scene();
  envScene.add(new THREE.Mesh(new THREE.SphereGeometry(100,48,24),skyShader(false)));
  const pmrem=new THREE.PMREMGenerator(renderer);
  scene.environment=pmrem.fromScene(envScene,0,1,200).texture;
  scene.environmentIntensity=1.25;
  pmrem.dispose();
  scene.fog=new THREE.FogExp2(0x9dbbe0,.00002);
  return {update(camera){sky.position.copy(camera.position);},sunDirection};
}

/* ------------------------------------------------------------------ */
/* Terrain: cone mountains, droplet erosion, geometry clipmap          */
/* ------------------------------------------------------------------ */

const GRID=641, SPAN=24000, ORIGIN_X=-12000, ORIGIN_Z=-16000, CELL=SPAN/(GRID-1);

function ridged(x,z) {
  let sum=0, amp=.55, weight=1;
  for(let o=0;o<4;o++) {
    let r=1-Math.abs(2*noise(x,z)-1); r*=r*weight;
    weight=clamp(r*2,0,1); sum+=r*amp; amp*=.5; x=x*2.03+19.1; z=z*2.03-7.7;
  }
  return sum;
}

function baseTerrain(hills) {
  // Foothills beside the runway stay modest; the summits grow with distance.
  const cones=hills.map(h=>({x:h.x,z:h.z,rx:h.rx*1.6,rz:h.rz*1.6,height:h.heightM*lerp(2.1,5.2,smooth(2200,8000,Math.hypot(h.x,h.z)))}));
  // Two summits with a notch between them, placed so the low sun shines through the gap.
  cones.push({x:-1750,z:-6500,rx:1700,rz:1800,height:1650},{x:-3900,z:-5600,rx:1900,rz:1900,height:1750},
    {x:-2350,z:-5800,rx:430,rz:520,height:1020},{x:-2800,z:-6000,rx:380,rz:500,height:1120},{x:-2080,z:-5650,rx:300,rz:420,height:850});
  return (x,z) => {
    const distant=smooth(2500,11000,Math.hypot(x,z+1200));
    const nearby=lerp(.45,1,smooth(1500,6500,Math.hypot(x,z+600)));
    let h=25+ridged(x/4300+3.1,z/4300-1.7)*(430+distant*1150)*nearby+noise(x/520,z/520)*45;
    for(const c of cones) {
      const warp=1+(noise(x/430+c.x,z/430+c.z)-.5)*.34;
      const r=Math.hypot((x-c.x)/c.rx,(z-c.z)/c.rz)*warp;
      if(r<1) {
        const angle=Math.atan2((z-c.z)/c.rz,(x-c.x)/c.rx), spoke=angle/(Math.PI*2)+.5+(noise(x/300,z/300)-.5)*.045;
        const rib=(count,shift)=>1-Math.abs(2*periodicNoise(spoke*count,shift,count,11)-1);
        const flute=(rib(17,c.x*.01)-.55)*.7+(rib(43,c.z*.01)-.55)*.35;
        const cone=c.height*Math.pow(1-r,1.3)*(1+flute*.34*smooth(0,.18,r)*(1-smooth(.55,1,r)))+60;
        const k=140, t=clamp(.5+.5*(cone-h)/k,0,1);
        h=lerp(h,cone,t)+k*t*(1-t);
      }
    }
    return h;
  };
}

// Droplets pick up rock while they speed up downhill and drop it where they slow.
function erode(data,drops) {
  const random=randomSource(9128), radius=2, brush=[];
  let total=0;
  for(let y=-radius;y<=radius;y++) for(let x=-radius;x<=radius;x++) {
    const w=radius-Math.hypot(x,y); if(w>0){brush.push([x,y,w]);total+=w;}
  }
  for(const b of brush) b[2]/=total;
  const offsets=brush.map(b=>b[1]*GRID+b[0]), weights=brush.map(b=>b[2]);
  for(let drop=0;drop<drops;drop++) {
    let x=random()*(GRID-1.001), z=random()*(GRID-1.001), dx=0, dz=0, speed=1.4, water=1, sediment=0;
    for(let life=0;life<42;life++) {
      const ix=x|0, iz=z|0, u=x-ix, v=z-iz, i=iz*GRID+ix;
      const a=data[i], b=data[i+1], c=data[i+GRID], d=data[i+GRID+1];
      const height=a*(1-u)*(1-v)+b*u*(1-v)+c*(1-u)*v+d*u*v;
      dx=dx*.08-((b-a)*(1-v)+(d-c)*v)*.92; dz=dz*.08-((c-a)*(1-u)+(d-b)*u)*.92;
      const length=Math.hypot(dx,dz); if(length<1e-6) break; dx/=length; dz/=length;
      x+=dx; z+=dz;
      if(x<radius||z<radius||x>=GRID-radius-2||z>=GRID-radius-2) break;
      const nx=x|0, nz=z|0, nu=x-nx, nv=z-nz, j=nz*GRID+nx;
      const next=data[j]*(1-nu)*(1-nv)+data[j+1]*nu*(1-nv)+data[j+GRID]*(1-nu)*nv+data[j+GRID+1]*nu*nv;
      const delta=next-height;
      const capacity=Math.max(-delta*speed*water*.55,.4);
      if(sediment>capacity||delta>0) {
        const amount=delta>0?Math.min(delta,sediment):(sediment-capacity)*.3; sediment-=amount;
        data[i]+=amount*(1-u)*(1-v); data[i+1]+=amount*u*(1-v); data[i+GRID]+=amount*(1-u)*v; data[i+GRID+1]+=amount*u*v;
      } else if(ix>=radius&&iz>=radius) {
        const amount=Math.min((capacity-sediment)*.34,-delta);
        for(let k=0;k<offsets.length;k++) data[i+offsets[k]]-=amount*weights[k];
        sediment+=amount;
      }
      speed=Math.sqrt(Math.max(.1,speed*speed-delta*.08)); water*=.975;
    }
  }
}

function erodedHeights(hills) {
  const base=baseTerrain(hills), data=new Float32Array(GRID*GRID);
  for(let z=0;z<GRID;z++) for(let x=0;x<GRID;x++) data[z*GRID+x]=base(ORIGIN_X+x*CELL,ORIGIN_Z+z*CELL);
  const original=data.slice();
  erode(data,190000);
  const sample=(array,gx,gz) => {
    const ix=gx|0, iz=gz|0, u=gx-ix, v=gz-iz, i=iz*GRID+ix;
    return lerp(lerp(array[i],array[i+1],u),lerp(array[i+GRID],array[i+GRID+1],u),v);
  };
  const delta=new Float32Array(GRID*GRID);
  for(let i=0;i<delta.length;i++) delta[i]=data[i]-original[i];
  return {
    height(x,z) {
      const gx=(x-ORIGIN_X)/CELL, gz=(z-ORIGIN_Z)/CELL;
      const inside=Math.min(gx,gz,GRID-2-gx,GRID-2-gz);
      if(inside<=0) return base(x,z);
      const h=sample(data,gx,gz);
      return inside<30 ? lerp(base(x,z),h,inside/30) : h;
    },
    delta(gx,gz) { return delta[gz*GRID+gx]; }
  };
}

function periodicNoise(x,y,period,seed) {
  const ix=Math.floor(x), iy=Math.floor(y), u=smooth(0,1,x-ix), v=smooth(0,1,y-iy);
  const h=(a,b)=>hash(((a%period)+period)%period+seed,((b%period)+period)%period+seed*3);
  return lerp(lerp(h(ix,iy),h(ix+1,iy),u),lerp(h(ix,iy+1),h(ix+1,iy+1),u),v);
}

function makeSurfaceTexture(kind,anisotropy) {
  const size=512, bytes=new Uint8Array(size*size*4), random=randomSource(71+kind*39);
  const palettes=[[[46,74,30],[122,140,62]],[[72,64,58],[158,143,124]],[[212,224,236],[252,253,255]]];
  const [dark,light]=palettes[kind];
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    let value=0, amp=.5;
    for(let p=4;p<=128;p*=2) { value+=periodicNoise(x/size*p,y/size*p,p,kind*17+p)*amp; amp*=.62; }
    value/=1.25;
    if(kind===1) {
      // Cracked, layered rock.
      const warp=periodicNoise(x/size*8,y/size*8,8,5)*2.2;
      value=value*.7+Math.abs(periodicNoise(x/size*6+warp,y/size*28,28,9)-.5)*.75;
    }
    const t=clamp((value-.5)*(kind===2?1.1:2.1)+.5+(random()-.5)*(kind===2?.12:.3),0,1), i=(y*size+x)*4;
    for(let c=0;c<3;c++) bytes[i+c]=lerp(dark[c],light[c],t);
    bytes[i+3]=255;
  }
  const tex=new THREE.DataTexture(bytes,size,size,THREE.RGBAFormat); tex.colorSpace=THREE.SRGBColorSpace;
  tex.wrapS=tex.wrapT=THREE.RepeatWrapping; tex.magFilter=THREE.LinearFilter; tex.minFilter=THREE.LinearMipMapLinearFilter;
  tex.generateMipmaps=true; tex.anisotropy=anisotropy; tex.needsUpdate=true; return tex;
}

// Normals and gully depth are baked at full erosion resolution so distant levels stay sharp.
function makeReliefTexture(heightAt,eroded) {
  const bytes=new Uint8Array(GRID*GRID*4), heights=new Float32Array(GRID*GRID), normal=new THREE.Vector3();
  for(let z=0;z<GRID;z++) for(let x=0;x<GRID;x++) heights[z*GRID+x]=heightAt(ORIGIN_X+x*CELL,ORIGIN_Z+z*CELL);
  for(let z=0;z<GRID;z++) for(let x=0;x<GRID;x++) {
    const i=z*GRID+x, l=heights[z*GRID+Math.max(0,x-1)], r=heights[z*GRID+Math.min(GRID-1,x+1)];
    const u=heights[Math.max(0,z-1)*GRID+x], d=heights[Math.min(GRID-1,z+1)*GRID+x];
    normal.set(l-r,2*CELL,u-d).normalize();
    const gully=clamp(((l+r+u+d)/4-heights[i])/9,-1,1);
    bytes[i*4]=(normal.x*.5+.5)*255; bytes[i*4+1]=(normal.z*.5+.5)*255;
    bytes[i*4+2]=(gully*.5+.5)*255; bytes[i*4+3]=clamp(.5+eroded.delta(x,z)/80,0,1)*255;
  }
  const tex=new THREE.DataTexture(bytes,GRID,GRID,THREE.RGBAFormat);
  tex.magFilter=THREE.LinearFilter; tex.minFilter=THREE.LinearMipMapLinearFilter;
  tex.generateMipmaps=true; tex.needsUpdate=true; return tex;
}

function splatMaterial(relief) {
  const maps=[0,1,2].map(kind=>makeSurfaceTexture(kind,8));
  const material=new THREE.MeshStandardMaterial({roughness:.96,envMapIntensity:.55});
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms,{grassMap:{value:maps[0]},rockMap:{value:maps[1]},snowMap:{value:maps[2]},reliefMap:{value:relief}});
    shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nvarying vec3 terrainWorld; varying vec3 terrainNormal;')
      .replace('#include <worldpos_vertex>','#include <worldpos_vertex>\nterrainWorld=(modelMatrix*vec4(position,1.0)).xyz; terrainNormal=normal;');
    shader.fragmentShader=shader.fragmentShader.replace('#include <common>',`#include <common>
      uniform sampler2D grassMap; uniform sampler2D rockMap; uniform sampler2D snowMap; uniform sampler2D reliefMap;
      varying vec3 terrainWorld; varying vec3 terrainNormal;
      vec3 terrainN; float terrainSnow;`)
      .replace('#include <color_fragment>',`#include <color_fragment>
      vec2 grid=(terrainWorld.xz-vec2(${ORIGIN_X}.0,${ORIGIN_Z}.0))/${SPAN}.0;
      vec4 relief=texture2D(reliefMap,grid*${((GRID-1)/GRID).toFixed(6)}+${(.5/GRID).toFixed(6)});
      float inGrid=smoothstep(0.0,0.03,min(min(grid.x,grid.y),min(1.0-grid.x,1.0-grid.y)));
      vec2 bn=relief.xy*2.0-1.0;
      terrainN=normalize(mix(normalize(terrainNormal),vec3(bn.x,sqrt(max(1.0-dot(bn,bn),0.05)),bn.y),inGrid));
      float gully=(relief.z*2.0-1.0)*inGrid;
      float slope=1.0-terrainN.y;
      vec2 p=terrainWorld.xz;
      float broad=texture2D(grassMap,p/1900.0).g;
      float medium=texture2D(rockMap,p/310.0).g;

      vec3 grass=texture2D(grassMap,p/11.0).rgb*0.55+texture2D(grassMap,p/97.0).rgb*0.45;
      grass*=0.72+broad*1.6;
      grass=mix(grass,grass*vec3(1.55,1.15,0.6),smoothstep(0.09,0.2,medium*broad*2.2));

      // Triplanar projection keeps rock from smearing on cliffs.
      vec3 blend=pow(abs(terrainN),vec3(4.0)); blend/=(blend.x+blend.y+blend.z);
      vec3 rock=texture2D(rockMap,terrainWorld.zy/74.0).rgb*blend.x
               +texture2D(rockMap,p/74.0).rgb*blend.y
               +texture2D(rockMap,terrainWorld.xy/74.0).rgb*blend.z;
      rock*=0.65+medium*1.6;

      vec3 snow=texture2D(snowMap,p/37.0).rgb;

      float wobble=(medium-0.2)*0.35+(broad-0.14)*0.5;
      float rockMix=smoothstep(0.16,0.30,slope+wobble*0.25);
      rockMix=max(rockMix,smoothstep(520.0,880.0,terrainWorld.y+wobble*320.0));
      rockMix=max(rockMix,smoothstep(0.12,0.6,gully)*smoothstep(0.06,0.16,slope));
      terrainSnow=smoothstep(760.0,900.0,terrainWorld.y+wobble*420.0+gully*260.0)
                 *(1.0-smoothstep(0.34,0.52,slope-gully*0.18));
      vec3 ground=mix(grass,rock,clamp(rockMix,0.0,1.0));
      ground*=1.0-clamp(gully,0.0,1.0)*0.42+clamp(-gully,0.0,1.0)*0.22;
      diffuseColor.rgb=mix(ground,snow,terrainSnow);`)
      .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
      roughnessFactor=mix(roughnessFactor,0.62,terrainSnow);`)
      .replace('#include <normal_fragment_maps>',`#include <normal_fragment_maps>
      normal=normalize((viewMatrix*vec4(terrainN,0.0)).xyz);`);
  };
  material.customProgramCacheKey=()=> 'skyline-splat-v2'; return material;
}

export function createTerrain(scene,hills) {
  const eroded=erodedHeights(hills);
  const heightAt=(x,z) => {
    const airport=Math.max(smooth(260,1050,Math.abs(x)),smooth(0,2400,Math.max(-3900-z,z-820,0)));
    // Keep the airport and the adjacent town on a common level surface.
    const town=1-(smooth(360,470,x)*(1-smooth(1450,2900,x))*smooth(-2400,-2200,z)*(1-smooth(250,450,z)));
    const level=airport*town;
    return level>0 ? Math.max(0,eroded.height(x,z)*level) : 0;
  };
  const material=splatMaterial(makeReliefTexture(heightAt,eroded));

  // Geometry clipmap: nested grids, each twice as coarse, that follow the aircraft.
  // Heights are cached so recentring only samples the rows that scrolled into view.
  const half=48, n=half*2+1, levels=[];
  for(let l=0;l<8;l++) {
    const step=8*2**l, geo=new THREE.BufferGeometry();
    geo.setAttribute('position',new THREE.BufferAttribute(new Float32Array(n*n*3),3));
    geo.setAttribute('normal',new THREE.BufferAttribute(new Float32Array(n*n*3),3));
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array((n-1)*(n-1)*6),1));
    const mesh=new THREE.Mesh(geo,material); mesh.receiveShadow=l<3; mesh.frustumCulled=false; scene.add(mesh);
    levels.push({step,geo,cx:Infinity,cz:Infinity,innerX:Infinity,innerZ:Infinity,raw:new Float32Array(n*n),spare:new Float32Array(n*n),shown:new Float32Array(n*n)});
  }
  function recentre(level,l,cx,cz) {
    const {step,geo,raw,spare,shown}=level, sx=(cx-level.cx)/step, sz=(cz-level.cz)/step;
    for(let j=0;j<n;j++) for(let i=0;i<n;i++) {
      const oi=i+sx, oj=j+sz;
      spare[j*n+i]=oi>=0&&oi<n&&oj>=0&&oj<n ? raw[oj*n+oi] : heightAt(cx+(i-half)*step,cz+(j-half)*step);
    }
    level.raw=spare; level.spare=raw; level.cx=cx; level.cz=cz;
    for(let j=0;j<n;j++) for(let i=0;i<n;i++) {
      const k=j*n+i, edge=Math.max(Math.abs(i-half),Math.abs(j-half));
      let h=spare[k];
      if(l<levels.length-1&&edge>half-4&&((i|j)&1)) {
        // Morph the rim toward the coarser level (every second vertex) to hide the seam.
        const di=i&1, dj=(j&1)*n;
        const coarse=(spare[k-di-dj]+spare[k+di-dj]+spare[k-di+dj]+spare[k+di+dj])/4;
        h=lerp(h,coarse,smooth(half-4,half,edge));
      }
      shown[k]=h;
    }
    const p=geo.attributes.position.array, normals=geo.attributes.normal.array;
    for(let j=0;j<n;j++) for(let i=0;i<n;i++) {
      const k=j*n+i, o=k*3, h=shown[k];
      p[o]=cx+(i-half)*step; p[o+1]=h; p[o+2]=cz+(j-half)*step;
      const nx=shown[i>0?k-1:k]-shown[i<n-1?k+1:k], nz=shown[j>0?k-n:k]-shown[j<n-1?k+n:k], ny=2*step;
      const length=Math.sqrt(nx*nx+ny*ny+nz*nz);
      normals[o]=nx/length; normals[o+1]=ny/length; normals[o+2]=nz/length;
    }
    geo.attributes.position.needsUpdate=geo.attributes.normal.needsUpdate=true;
  }
  function update(x,z) {
    for(let l=0;l<levels.length;l++) {
      const level=levels[l], {step,geo}=level, cx=Math.floor(x/(step*2))*step*2, cz=Math.floor(z/(step*2))*step*2;
      const inner=l?levels[l-1]:null, moved=cx!==level.cx||cz!==level.cz;
      if(!moved&&(!inner||(inner.cx===level.innerX&&inner.cz===level.innerZ))) continue;
      if(moved) recentre(level,l,cx,cz);
      level.innerX=inner?.cx; level.innerZ=inner?.cz;
      const index=geo.index.array;
      let count=0;
      for(let j=0;j<n-1;j++) for(let i=0;i<n-1;i++) {
        const mx=cx+(i-half+.5)*step, mz=cz+(j-half+.5)*step;
        if(inner&&Math.abs(mx-inner.cx)<half*inner.step&&Math.abs(mz-inner.cz)<half*inner.step) continue;
        const a=j*n+i;
        index[count++]=a; index[count++]=a+n; index[count++]=a+1; index[count++]=a+1; index[count++]=a+n; index[count++]=a+n+1;
      }
      geo.index.needsUpdate=true; geo.setDrawRange(0,count);
    }
  }
  return {heightAt,update};
}

/* ------------------------------------------------------------------ */
/* Interior mapping: a ray traced room behind every window             */
/* ------------------------------------------------------------------ */

export function createInteriorMaterial(color=0xffffff) {
  const material=new THREE.MeshStandardMaterial({color,roughness:.85});
  material.onBeforeCompile=shader=>{
    shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nvarying vec3 roomPos; varying vec3 roomFace;')
      .replace('#include <project_vertex>',`#include <project_vertex>
        vec4 roomWorld=vec4(transformed,1.0);
        #ifdef USE_INSTANCING
          roomWorld=instanceMatrix*roomWorld;
        #endif
        roomPos=(modelMatrix*roomWorld).xyz; roomFace=objectNormal;`);
    shader.fragmentShader=shader.fragmentShader.replace('#include <common>',`#include <common>
      varying vec3 roomPos; varying vec3 roomFace;
      float roomGlass; vec3 roomGlow;
      float roomHash(vec2 c){ return fract(sin(dot(c,vec2(127.1,311.7)))*43758.5453); }`)
      .replace('#include <color_fragment>',`#include <color_fragment>
      roomGlass=0.0; roomGlow=vec3(0.0);
      vec3 face=normalize(roomFace);
      if(abs(face.y)<0.5) {
        vec3 tangent=vec3(face.z,0.0,-face.x);
        vec2 uv=vec2(dot(roomPos,tangent),roomPos.y-0.35);
        vec2 size=vec2(3.2,3.0);
        vec2 cell=floor(uv/size), f=fract(uv/size);
        vec2 aa=fwidth(uv/size);
        float window=smoothstep(0.11-aa.x,0.11+aa.x,f.x)*(1.0-smoothstep(0.89-aa.x,0.89+aa.x,f.x))
                    *smoothstep(0.2-aa.y,0.2+aa.y,f.y)*(1.0-smoothstep(0.86-aa.y,0.86+aa.y,f.y));
        window*=step(0.0,uv.y);
        vec3 view=normalize(roomPos-cameraPosition);
        // Ray in room units: x along the wall, y up, z into the building.
        vec3 ray=vec3(dot(view,tangent)/size.x, view.y/size.y, max(-dot(view,face),0.001)/3.5);
        ray+=vec3(1e-6);
        vec3 start=vec3(f,0.0);
        vec3 hits=(step(vec3(0.0),ray)-start)/ray;
        float t=min(hits.x,min(hits.y,hits.z));
        vec3 hit=start+ray*t;
        float id=roomHash(cell+face.xz*17.0), id2=roomHash(cell*1.7+4.3+face.xz);
        vec3 paint=id<0.33?vec3(0.55,0.34,0.16):(id<0.66?vec3(0.18,0.34,0.42):vec3(0.46,0.42,0.34));
        vec3 room;
        if(hits.z<=t+1e-5) {
          room=paint*0.85;
          float picture=step(abs(hit.x-(0.3+id2*0.4)),0.14)*step(abs(hit.y-0.66),0.11);
          float door=step(abs(hit.x-(id>0.5?0.14:0.84)),0.09)*step(hit.y,0.66);
          room=mix(room,vec3(0.04,0.09,0.16),picture);
          room=mix(room,vec3(0.12,0.065,0.03),door);
        } else if(hits.y<=t+1e-5) {
          room=ray.y<0.0?vec3(0.16,0.09,0.045)*(0.8+0.35*step(0.5,fract(hit.x*6.0))):vec3(0.6,0.58,0.52);
          if(ray.y>0.0) room+=vec3(2.2,1.7,1.0)*step(abs(hit.x-0.5),0.13)*step(abs(hit.z-0.5),0.13)*step(0.45,id2);
        } else {
          room=paint*0.55;
        }
        // Furniture standing part way into the room gives real parallax.
        float tz=0.55/ray.z;
        if(tz<t) {
          vec3 m=start+ray*tz;
          float centre=0.28+id2*0.44;
          if(abs(m.x-centre)<0.2 && m.y<0.3 && m.y>0.0) room=vec3(0.075,0.04,0.025);
          if(abs(m.x-centre-0.04)<0.055 && m.y>0.3 && m.y<0.47) room=vec3(0.02,0.03,0.045);
        }
        room*=mix(1.0,0.55,clamp(hit.z,0.0,1.0));
        float lit=step(0.45,id2);
        float curtain=step(f.x,0.11+roomHash(cell+9.0)*0.3)*step(0.6,roomHash(cell+2.0));
        room=mix(room,paint.zxy*0.7,curtain);
        // Fade to an average tone when a window is smaller than a pixel.
        float detail=1.0-smoothstep(0.2,0.55,max(aa.x,aa.y));
        room=mix(vec3(0.12,0.13,0.15),room,detail);
        float frame=step(abs(f.x-0.5),0.012)*detail;
        room=mix(room,vec3(0.6),frame);
        roomGlass=window;
        roomGlow=room*(0.28+lit*0.55)*window;
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(0.015,0.025,0.035),window);
      }`)
      .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
      roughnessFactor=mix(roughnessFactor,0.08,roomGlass);`)
      .replace('#include <emissivemap_fragment>',`#include <emissivemap_fragment>
      totalEmissiveRadiance+=roomGlow;`);
  };
  material.customProgramCacheKey=()=> 'skyline-room-v2';
  return material;
}

/* ------------------------------------------------------------------ */
/* Wave function collapse: streets and roadway                         */
/* ------------------------------------------------------------------ */

// Exits are bits: north 1, east 2, south 4, west 8. Tile 0 is a building block.
const TILE_WEIGHTS={0:9, 5:6, 10:6, 3:1, 6:1, 12:1, 9:1, 7:1.3, 11:1.3, 13:1.3, 14:1.3, 15:1.2};

function collapseStreets(nx,nz,seed) {
  const dirs=[[0,-1,1,4],[1,0,2,8],[0,1,4,1],[-1,0,8,2]];
  const all=Object.keys(TILE_WEIGHTS).map(Number), random=randomSource(seed);
  for(let attempt=0;attempt<40;attempt++) {
    const domains=Array.from({length:nx*nz},(_,i)=>{
      const x=i%nx, z=Math.floor(i/nx);
      // An avenue down the middle and one across gives the network a spine.
      if(x===Math.floor(nx/2)&&z===Math.floor(nz/2)) return [15];
      return all.filter(m=>dirs.every(([dx,dz,bit])=>(x+dx>=0&&x+dx<nx&&z+dz>=0&&z+dz<nz)||!(m&bit)));
    });
    const queue=domains.map((_,i)=>i);
    let failed=false;
    const propagate=()=>{
      while(queue.length&&!failed) {
        const i=queue.pop(), x=i%nx, z=Math.floor(i/nx);
        for(const [dx,dz,bit,opposite] of dirs) {
          const xx=x+dx, zz=z+dz; if(xx<0||xx>=nx||zz<0||zz>=nz) continue;
          const j=zz*nx+xx, before=domains[j].length;
          const canOn=domains[i].some(m=>m&bit), canOff=domains[i].some(m=>!(m&bit));
          domains[j]=domains[j].filter(m=>(m&opposite)?canOn:canOff);
          if(!domains[j].length) failed=true;
          else if(domains[j].length!==before) queue.push(j);
        }
      }
    };
    propagate();
    while(!failed) {
      // Collapse the most constrained cell first.
      let best=-1, score=Infinity;
      for(let i=0;i<domains.length;i++) if(domains[i].length>1) { const s=domains[i].length+random()*.9; if(s<score){score=s;best=i;} }
      if(best<0) return domains.map(d=>d[0]);
      let pick=random()*domains[best].reduce((sum,m)=>sum+TILE_WEIGHTS[m],0), chosen=domains[best][0];
      for(const m of domains[best]) { pick-=TILE_WEIGHTS[m]; if(pick<=0){chosen=m;break;} }
      domains[best]=[chosen]; queue.push(best); propagate();
    }
  }
  return new Array(nx*nz).fill(0).map((_,i)=>(i%nx)%3===1?5:0);
}

export function createStreetDistrict(scene) {
  const random=randomSource(171), group=new THREE.Group(); scene.add(group);
  const standard=(color,roughness=.95)=>new THREE.MeshStandardMaterial({color,roughness});
  const asphalt=standard(0x2b2f32), paint=standard(0xe9d98a,.8), white=standard(0xd8dcd8,.8);
  const paving=standard(0x8d8c82), lawn=standard(0x466b34,1), facade=createInteriorMaterial(), roof=standard(0x4a5155,.9);
  const cube=new THREE.BoxGeometry(1,1,1), batches=new Map();
  const block=(material,x,y,z,w,h,d,color)=>{
    if(!batches.has(material)) batches.set(material,[]);
    batches.get(material).push([x,y,z,w,h,d,color]);
  };
  const walls=[0xb9876a,0xd5c6a8,0x8f9aa3,0xc8b59a,0x9d5f4c,0xdad8d0,0x6f7f8c];
  const building=(x,z,w,d,h)=>{
    block(facade,x,h/2+.24,z,w,h,d,walls[Math.floor(random()*walls.length)]);
    block(roof,x,h+.42,z,w+.6,.36,d+.6);
    block(roof,x+w*.18,h+1.1,z-d*.15,w*.25,1,d*.22);
  };
  const tile=44, road=14, nx=22, nz=28, tiles=collapseStreets(nx,nz,4242);
  const dirs=[[0,-1,1],[1,0,2],[0,1,4],[-1,0,8]];
  for(let z=0;z<nz;z++) for(let x=0;x<nx;x++) {
    const mask=tiles[z*nx+x], wx=490+x*tile, wz=200-(nz-1-z)*tile;
    // Downtown sits toward the middle and has the tall towers.
    const centre=Math.max(0,1-Math.hypot((x-nx*.45)/(nx*.55),(z-nz*.5)/(nz*.55)));
    if(mask===0) {
      block(paving,wx,.1,wz,tile,.2,tile);
      if(random()<.1) { block(lawn,wx,.23,wz,36,.08,36); continue; }
      if(random()<.35*centre+.08) building(wx,wz,27,27,18+Math.floor(random()*5+centre*12)*3);
      else for(const sx of [-1,1]) for(const sz of [-1,1]) {
        building(wx+sx*10.5,wz+sz*10.5,15+random()*3,15+random()*3,6+Math.floor(random()*3+centre*6)*3);
      }
      continue;
    }
    block(lawn,wx,.05,wz,tile,.1,tile);
    block(asphalt,wx,.13,wz,road,.1,road);
    for(const [dx,dz,bit] of dirs) {
      const ns=dz!==0;
      if(!(mask&bit)) { block(paving,wx+dx*(road/2+1.5),.17,wz+dz*(road/2+1.5),ns?road:3,.14,ns?3:road); continue; }
      const reach=(tile-road)/2, mid=road/2+reach/2;
      block(asphalt,wx+dx*mid,.13,wz+dz*mid,ns?road:reach,.1,ns?reach:road);
      for(const s of [-1,1]) block(paving,wx+dx*mid+(ns?s*(road/2+1.5):0),.17,wz+dz*mid+(ns?0:s*(road/2+1.5)),ns?3:reach,.14,ns?reach:3);
      for(let k=0;k<2;k++) block(paint,wx+dx*(10.5+k*7.5),.19,wz+dz*(10.5+k*7.5),ns?.35:4,.03,ns?4:.35);
      // Zebra crossings where three or more streets meet.
      if([7,11,13,14,15].includes(mask)) for(let s=-5;s<=5;s+=2.5)
        block(white,wx+dx*8.6+(ns?s:0),.19,wz+dz*8.6+(ns?0:s),ns?1.1:2.6,.03,ns?2.6:1.1);
    }
    for(const sx of [-1,1]) for(const sz of [-1,1]) {
      if(random()<.72) building(wx+sx*16.5,wz+sz*16.5,10,10,6+Math.floor(random()*3+centre*5)*3);
    }
  }
  const dummy=new THREE.Object3D(), tint=new THREE.Color();
  for(const [material,items] of batches) {
    const mesh=new THREE.InstancedMesh(cube,material,items.length);
    items.forEach(([x,y,z,w,h,d,color],i)=>{
      dummy.position.set(x,y,z); dummy.scale.set(w,h,d); dummy.updateMatrix(); mesh.setMatrixAt(i,dummy.matrix);
      if(color!==undefined) mesh.setColorAt(i,tint.setHex(color));
    });
    mesh.receiveShadow=true; mesh.castShadow=material===facade; mesh.computeBoundingSphere(); group.add(mesh);
  }
  return group;
}

/* ------------------------------------------------------------------ */
/* Aircraft effects: jet, shock diamonds, wingtip vortices             */
/* ------------------------------------------------------------------ */

const logVertexPars=`#include <common>
#include <logdepthbuf_pars_vertex>`;

function plumeMaterial() {
  return new THREE.ShaderMaterial({transparent:true,depthWrite:false,side:THREE.DoubleSide,blending:THREE.AdditiveBlending,
    uniforms:{time:{value:0},burn:{value:0}},
    vertexShader:`${logVertexPars}
      varying vec2 vUv;
      void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader:`#include <logdepthbuf_pars_fragment>
      uniform float time; uniform float burn; varying vec2 vUv;
      void main(){
        #include <logdepthbuf_fragment>
        float along=1.0-vUv.y, across=abs(vUv.x-0.5)*2.0;
        // Standing shock cells: the jet repeatedly over and under expands.
        float cell=fract(along*6.0-0.25);
        float pinch=abs(cell-0.5)*2.0;
        float width=(0.34+0.42*pinch)*(1.0-along*0.45);
        float body=1.0-smoothstep(width*0.55,width,across);
        float diamond=1.0-smoothstep(0.55,1.0,abs(cell-0.5)*3.2+across/max(width,0.01));
        float fade=pow(1.0-along,1.3);
        float flicker=0.9+0.1*sin(time*47.0+along*31.0);
        vec3 col=vec3(0.10,0.30,1.0)*body*0.9+vec3(1.0,0.45,0.12)*body*(1.0-along)*0.35;
        col+=vec3(5.0,3.6,2.6)*diamond;
        gl_FragColor=vec4(col*fade*flicker*burn,1.0);
      }`});
}

function softDot() {
  const size=64, bytes=new Uint8Array(size*size*4);
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const r=Math.hypot(x-31.5,y-31.5)/31.5, a=Math.pow(clamp(1-r,0,1),2);
    bytes.set([255,255,255,a*255],(y*size+x)*4);
  }
  const t=new THREE.DataTexture(bytes,size,size); t.magFilter=THREE.LinearFilter; t.minFilter=THREE.LinearFilter; t.needsUpdate=true; return t;
}

export function createFlightEffects(scene,aircraft) {
  const jet=new THREE.Group(); aircraft.add(jet); jet.visible=false;
  const skin=new THREE.MeshStandardMaterial({color:0xaebcc6,metalness:.92,roughness:.22});
  const dark=new THREE.MeshStandardMaterial({color:0x263743,metalness:.8,roughness:.35});
  const glass=new THREE.MeshStandardMaterial({color:0x31556b,metalness:.9,roughness:.06});
  function part(geometry,material,x,y,z) {
    const m=new THREE.Mesh(geometry,material); m.position.set(x,y,z); m.castShadow=true; jet.add(m); return m;
  }
  const body=part(new THREE.SphereGeometry(1,32,20),skin,0,.12,-.1); body.scale.set(.68,.54,4.55);
  const nose=part(new THREE.ConeGeometry(.49,1.8,24),skin,0,.12,-4.0); nose.rotation.x=-Math.PI/2;
  const canopy=part(new THREE.SphereGeometry(1,24,16),glass,0,.47,-2.2); canopy.scale.set(.39,.42,1.02);
  function wing(points,y,material) {
    const shape=new THREE.Shape(); shape.moveTo(points[0][0],-points[0][1]);
    for(const [x,z] of points.slice(1)) shape.lineTo(x,-z); shape.closePath();
    const m=new THREE.Mesh(new THREE.ExtrudeGeometry(shape,{depth:.075,bevelEnabled:false}),material);
    m.rotation.x=-Math.PI/2; m.position.y=y; m.castShadow=true; jet.add(m);
  }
  wing([[-.4,-2],[-4.9,1.1],[-4.4,1.8],[-.45,.9],[.45,.9],[4.4,1.8],[4.9,1.1],[.4,-2]],.05,skin);
  wing([[-.3,2.2],[-2,3.6],[-1.8,4.1],[0,3.6],[1.8,4.1],[2,3.6],[.3,2.2]],.13,skin);
  const fin=part(new THREE.BoxGeometry(.12,1.45,1.15),skin,0,.82,3.1); fin.rotation.x=-.32;
  const nozzle=part(new THREE.CylinderGeometry(.42,.48,.65,24,1,true),dark,0,.1,4.05); nozzle.rotation.x=Math.PI/2;
  const jetGear=new THREE.Group(); jet.add(jetGear);
  const tire=new THREE.MeshStandardMaterial({color:0x20262a,roughness:.95});
  for(const [x,z] of [[-.9,.65],[.9,.65],[0,-2.9]]) {
    const leg=new THREE.Mesh(new THREE.CylinderGeometry(.065,.065,.55,8),dark); leg.position.set(x,-.29,z); jetGear.add(leg);
    const wheel=new THREE.Mesh(new THREE.CylinderGeometry(.31,.31,.18,14),tire); wheel.rotation.z=Math.PI/2; wheel.position.set(x,-.61,z); jetGear.add(wheel);
  }

  // Afterburner: two crossed plume cards plus a glow at each shock diamond.
  const flame=new THREE.Group(); flame.position.set(0,.1,4.35); jet.add(flame);
  const plume=plumeMaterial(), length=6.4;
  const card=new THREE.PlaneGeometry(1.5,length); card.rotateX(-Math.PI/2); card.translate(0,0,length/2);
  for(const roll of [0,Math.PI/2]) { const m=new THREE.Mesh(card,plume); m.rotation.z=roll; flame.add(m); }
  const dot=softDot(), diamonds=[];
  for(let i=0;i<6;i++) {
    const s=new THREE.Sprite(new THREE.SpriteMaterial({map:dot,color:new THREE.Color(i<2?0xffd9b0:0x7ab8ff).multiplyScalar(2.2),transparent:true,blending:THREE.AdditiveBlending,depthWrite:false,fog:false}));
    s.position.z=length*(i+.75)/6; s.scale.setScalar(.85-i*.09); flame.add(s); diamonds.push(s);
  }
  const light=new THREE.PointLight(0x8ab8ff,0,16,2); light.position.z=4.8; jet.add(light);

  // Wingtip vortices: camera facing ribbons that curl and spread as they age.
  const POINTS=110, trails=[];
  const vortexMaterial=new THREE.ShaderMaterial({transparent:true,depthWrite:false,side:THREE.DoubleSide,
    uniforms:{strength:{value:0}},
    vertexShader:`${logVertexPars}
      attribute float age; attribute float side; varying float vAge; varying float vSide; varying float vEye;
      void main(){ vAge=age; vSide=side; vEye=distance(position,cameraPosition); gl_Position=projectionMatrix*viewMatrix*vec4(position,1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader:`#include <logdepthbuf_pars_fragment>
      uniform float strength; varying float vAge; varying float vSide; varying float vEye;
      void main(){
        #include <logdepthbuf_fragment>
        float soft=1.0-vSide*vSide;
        float alpha=soft*pow(1.0-vAge,2.0)*smoothstep(0.0,0.03,vAge)*strength*smoothstep(5.0,20.0,vEye);
        gl_FragColor=vec4(vec3(1.05,1.08,1.12),alpha);
      }`});
  for(const side of [-1,1]) {
    const geometry=new THREE.BufferGeometry();
    const attribute=(size)=>{const a=new THREE.BufferAttribute(new Float32Array(POINTS*2*size),size); a.setUsage(THREE.DynamicDrawUsage); return a;};
    geometry.setAttribute('position',attribute(3)); geometry.setAttribute('age',attribute(1)); geometry.setAttribute('side',attribute(1));
    const index=[];
    for(let i=0;i<POINTS-1;i++) { const k=i*2; index.push(k,k+1,k+2,k+1,k+3,k+2); }
    geometry.setIndex(index); geometry.setDrawRange(0,0);
    const mesh=new THREE.Mesh(geometry,vortexMaterial); mesh.frustumCulled=false; scene.add(mesh);
    trails.push({side,mesh,points:[]});
  }
  const tip=new THREE.Vector3(), along=new THREE.Vector3(), toEye=new THREE.Vector3(), across=new THREE.Vector3(), here=new THREE.Vector3();

  function update(state,isJet,dt,camera) {
    jet.visible=isJet;
    const gear=clamp(state.gearBlend??(state.gearDown?1:0),0,1);
    jetGear.visible=gear>.015; jetGear.position.y=(1-gear)*.5;
    const burn=isJet?smooth(.72,.98,state.throttle):0;
    flame.visible=burn>.01; flame.scale.set(.7+burn*.3,.7+burn*.3,Math.max(.01,.45+burn*.55));
    plume.uniforms.burn.value=burn; plume.uniforms.time.value=state.elapsed; light.intensity=burn*30;
    diamonds.forEach((s,i)=>{ s.material.opacity=burn*(.85-i*.1)*(.88+.12*Math.sin(state.elapsed*40+i*2)); });

    aircraft.updateMatrixWorld(true);
    const load=Math.min(1,Math.abs(state.pitch)+Math.abs(state.roll)*.8);
    const strength=smooth(26,48,state.airspeed)*(.55+.45*load);
    const active=!state.grounded&&state.viewMode==='exterior'&&strength>.02;
    vortexMaterial.uniforms.strength.value=strength*.95;
    for(const trail of trails) {
      const {points,mesh}=trail;
      mesh.visible=active;
      if(!active) { points.length=0; continue; }
      tip.set(trail.side*(isJet?4.8:6.4),.2,isJet?1.45:.25).applyMatrix4(aircraft.matrixWorld);
      if(points.length&&tip.distanceTo(points[0])>40) points.length=0;
      if(!points.length||tip.distanceTo(points[0])>1.0) points.unshift(tip.clone());
      if(points.length>POINTS) points.length=POINTS;
      const {position,age,side}=mesh.geometry.attributes;
      for(let i=0;i<points.length;i++) {
        const t=i/(POINTS-1), a=points[Math.max(0,i-1)], b=points[Math.min(points.length-1,i+1)];
        here.copy(points[i]);
        const curl=i*.42*trail.side, spread=Math.min(.55,i*.012);
        here.x+=Math.cos(curl)*spread; here.y+=Math.sin(curl)*spread-t*1.2;
        along.subVectors(a,b); toEye.subVectors(camera.position,here);
        across.crossVectors(along,toEye).normalize().multiplyScalar(.13+t*.6);
        position.setXYZ(i*2,here.x-across.x,here.y-across.y,here.z-across.z);
        position.setXYZ(i*2+1,here.x+across.x,here.y+across.y,here.z+across.z);
        age.setX(i*2,t); age.setX(i*2+1,t); side.setX(i*2,-1); side.setX(i*2+1,1);
      }
      position.needsUpdate=age.needsUpdate=side.needsUpdate=true;
      mesh.geometry.setDrawRange(0,Math.max(0,points.length-1)*6);
    }
  }
  return {update,jet};
}

/* ------------------------------------------------------------------ */
/* Crepuscular rays: screen space light shafts from the unblocked sun  */
/* ------------------------------------------------------------------ */

export function createPostProcessing(renderer) {
  const target=(samples=0)=>new THREE.WebGLRenderTarget(4,4,{type:THREE.HalfFloatType,samples});
  const main=target(4); main.depthTexture=new THREE.DepthTexture(4,4);
  let ping=target(), pong=target();
  const camera=new THREE.OrthographicCamera(-1,1,1,-1,0,1), quad=new THREE.Mesh(new THREE.PlaneGeometry(2,2)), stage=new THREE.Scene();
  stage.add(quad); quad.frustumCulled=false;
  const pass=(uniforms,fragmentShader)=>new THREE.ShaderMaterial({uniforms,depthTest:false,depthWrite:false,
    vertexShader:`varying vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position.xy,0.0,1.0); }`,fragmentShader});
  const sunUv=new THREE.Vector2(), aspect={value:1};

  // Only open sky near the sun emits; mountains, clouds and the plane block it.
  const mask=pass({colorMap:{value:main.texture},depthMap:{value:main.depthTexture},sunUv:{value:sunUv},aspect},
    `uniform sampler2D colorMap; uniform sampler2D depthMap; uniform vec2 sunUv; uniform float aspect; varying vec2 vUv;
     void main(){
       float open=step(0.99999,texture2D(depthMap,vUv).x);
       vec2 d=(vUv-sunUv)*vec2(aspect,1.0);
       float near=exp(-dot(d,d)*17.0);
       float core=exp(-dot(d,d)*420.0);
       gl_FragColor=vec4(vec3(1.0,0.77,0.46)*open*(near*0.42+core*2.6),1.0);
     }`);
  const blur=pass({map:{value:null},sunUv:{value:sunUv},reach:{value:1}},
    `uniform sampler2D map; uniform vec2 sunUv; uniform float reach; varying vec2 vUv;
     void main(){
       vec2 delta=(sunUv-vUv)*reach/24.0;
       vec2 uv=vUv; vec3 sum=vec3(0.0); float weight=1.0, total=0.0;
       for(int i=0;i<24;i++){ sum+=texture2D(map,uv).rgb*weight; total+=weight; uv+=delta; weight*=0.96; }
       gl_FragColor=vec4(sum/total,1.0);
     }`);
  const composite=pass({colorMap:{value:main.texture},rayMap:{value:null},intensity:{value:0}},
    `uniform sampler2D colorMap; uniform sampler2D rayMap; uniform float intensity; varying vec2 vUv;
     void main(){
       vec3 col=texture2D(colorMap,vUv).rgb+texture2D(rayMap,vUv).rgb*intensity;
       gl_FragColor=vec4(col,1.0);
       #include <tonemapping_fragment>
       #include <colorspace_fragment>
     }`);
  const draw=(material,output)=>{ quad.material=material; renderer.setRenderTarget(output); renderer.render(stage,camera); };
  const size=new THREE.Vector2(), sunPoint=new THREE.Vector3(), forward=new THREE.Vector3();

  return {
    render(scene,view) {
      renderer.getDrawingBufferSize(size);
      if(main.width!==size.x||main.height!==size.y) {
        main.setSize(size.x,size.y);
        ping.setSize(Math.ceil(size.x/3),Math.ceil(size.y/3)); pong.setSize(Math.ceil(size.x/3),Math.ceil(size.y/3));
        aspect.value=size.x/size.y;
      }
      renderer.setRenderTarget(main); renderer.render(scene,view);
      view.getWorldDirection(forward);
      sunPoint.copy(view.position).addScaledVector(sunDirection,10000).project(view);
      sunUv.set(sunPoint.x*.5+.5,sunPoint.y*.5+.5);
      const off=Math.max(Math.abs(sunPoint.x),Math.abs(sunPoint.y));
      const intensity=forward.dot(sunDirection)>0 ? 1-smooth(1.1,1.8,off) : 0;
      composite.uniforms.intensity.value=intensity*1.3;
      if(intensity>0) {
        draw(mask,ping);
        blur.uniforms.map.value=ping.texture; blur.uniforms.reach.value=1; draw(blur,pong);
        blur.uniforms.map.value=pong.texture; blur.uniforms.reach.value=.35; draw(blur,ping);
      }
      composite.uniforms.rayMap.value=ping.texture;
      draw(composite,null);
    }
  };
}
