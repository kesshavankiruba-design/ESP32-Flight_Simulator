import * as THREE from './three.module.js';

const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
const smooth = (a,b,v) => { const t=clamp((v-a)/(b-a),0,1); return t*t*(3-2*t); };
const hash = (x,z) => { const v=Math.sin(x*127.1+z*311.7)*43758.5453; return v-Math.floor(v); };
function noise(x,z) {
  const a=Math.floor(x), b=Math.floor(z), u=smooth(0,1,x-a), v=smooth(0,1,z-b);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(hash(a,b),hash(a+1,b),u),THREE.MathUtils.lerp(hash(a,b+1),hash(a+1,b+1),u),v);
}
function randomSource(seed) { return () => { seed=(Math.imul(seed,1664525)+1013904223)>>>0; return seed/4294967296; }; }

// A seeded height field, with droplets removing material along downhill paths.
function erodedMountains(hills) {
  const size=257, span=48000, origin=-24000, cell=span/(size-1), data=new Float32Array(size*size), random=randomSource(9128);
  for(let z=0;z<size;z++) for(let x=0;x<size;x++) {
    const wx=origin+x*cell, wz=origin+z*cell;
    const ridge=1-Math.abs(2*noise(wx/3700+12,wz/3700-8)-1);
    const detail=1-Math.abs(2*noise(wx/1050-7,wz/1050+3)-1);
    const distant=smooth(2800,8500,Math.hypot(wx,wz+1200));
    let h=35+ridge*ridge*(440+distant*800)+detail*detail*(105+distant*170)+noise(wx/360,wz/360)*35;
    for(const hill of hills) {
      const r=Math.hypot((wx-hill.x)/hill.rx,(wz-hill.z)/hill.rz);
      if(r<1) h=Math.max(h, hill.heightM*1.6*(1-r)**1.45+35);
    }
    data[z*size+x]=h;
  }
  const sample=(x,z) => {
    const ix=Math.floor(x), iz=Math.floor(z), u=x-ix, v=z-iz, i=iz*size+ix;
    const a=data[i], b=data[i+1], c=data[i+size], d=data[i+size+1];
    return { h:(a*(1-u)+b*u)*(1-v)+(c*(1-u)+d*u)*v, dx:(b-a)*(1-v)+(d-c)*v, dz:(c-a)*(1-u)+(d-b)*u, i,u,v };
  };
  for(let drop=0;drop<26000;drop++) {
    let x=2+random()*(size-5), z=2+random()*(size-5), vx=0,vz=0,speed=1,water=1,sediment=0;
    for(let life=0;life<28;life++) {
      const old=sample(x,z); vx=vx*.18-old.dx*.82; vz=vz*.18-old.dz*.82;
      const len=Math.hypot(vx,vz); if(len<1e-6) break; vx/=len; vz/=len;
      const nx=x+vx, nz=z+vz; if(nx<1||nz<1||nx>=size-2||nz>=size-2) break;
      const next=sample(nx,nz), delta=next.h-old.h, capacity=Math.max(-delta*speed*water*3,.02);
      let amount;
      if(sediment>capacity||delta>0) { amount=delta>0?Math.min(delta,sediment):(sediment-capacity)*.22; sediment-=amount; }
      else { const erode=Math.min((capacity-sediment)*.12,Math.max(0,-delta)); amount=-erode; sediment+=erode; }
      const {i,u,v}=old; data[i]+=amount*(1-u)*(1-v); data[i+1]+=amount*u*(1-v); data[i+size]+=amount*(1-u)*v; data[i+size+1]+=amount*u*v;
      speed=Math.sqrt(Math.max(.05,speed*speed-delta*.06)); water*=.96; x=nx; z=nz;
    }
  }
  return (x,z) => {
    const gx=(x-origin)/cell, gz=(z-origin)/cell;
    if(gx<1||gz<1||gx>=size-2||gz>=size-2) return 90+noise(x/4200,z/4200)*260;
    return sample(gx,gz).h;
  };
}

function makeSurfaceTexture(kind) {
  const size=256, bytes=new Uint8Array(size*size*4), random=randomSource(71+kind*39);
  const bases=[[102,123,64],[113,104,89],[223,229,227]];
  function periodic(x,y,frequency) {
    const px=x/size*frequency,py=y/size*frequency,ix=Math.floor(px),iy=Math.floor(py),u=smooth(0,1,px-ix),v=smooth(0,1,py-iy);
    const h=(a,b)=>hash((a+frequency)%frequency,(b+frequency)%frequency);
    return THREE.MathUtils.lerp(THREE.MathUtils.lerp(h(ix,iy),h(ix+1,iy),u),THREE.MathUtils.lerp(h(ix,iy+1),h(ix+1,iy+1),u),v);
  }
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const u=x/size*Math.PI*2,v=y/size*Math.PI*2;
    const layers=(periodic(x,y,4)-.5)*48+(periodic(x,y,13)-.5)*26+(periodic(x,y,39)-.5)*14;
    const grain=layers+(random()-.5)*24+Math.sin(u*11+Math.sin(v*7))*5+Math.cos(v*17+u*5)*4;
    const strata=kind===1?Math.sin(v*13+Math.sin(u*3)*2)*12:0, i=(y*size+x)*4;
    for(let c=0;c<3;c++) bytes[i+c]=clamp(bases[kind][c]+grain+strata,0,255); bytes[i+3]=255;
  }
  const tex=new THREE.DataTexture(bytes,size,size,THREE.RGBAFormat); tex.colorSpace=THREE.SRGBColorSpace;
  tex.wrapS=tex.wrapT=THREE.RepeatWrapping; tex.magFilter=THREE.LinearFilter; tex.minFilter=THREE.LinearMipMapLinearFilter;
  tex.generateMipmaps=true; tex.anisotropy=4; tex.needsUpdate=true; return tex;
}

function splatMaterial() {
  const maps=[0,1,2].map(makeSurfaceTexture), material=new THREE.MeshStandardMaterial({roughness:1});
  material.onBeforeCompile = shader => {
    shader.uniforms.grassMap={value:maps[0]}; shader.uniforms.rockMap={value:maps[1]}; shader.uniforms.snowMap={value:maps[2]};
    shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nvarying vec3 terrainWorld; varying vec3 terrainNormal;')
      .replace('#include <worldpos_vertex>','#include <worldpos_vertex>\nterrainWorld=(modelMatrix*vec4(position,1.0)).xyz; terrainNormal=normalize(mat3(modelMatrix)*normal);');
    shader.fragmentShader=shader.fragmentShader.replace('#include <common>',`#include <common>
      uniform sampler2D grassMap; uniform sampler2D rockMap; uniform sampler2D snowMap;
      varying vec3 terrainWorld; varying vec3 terrainNormal;`)
      .replace('#include <color_fragment>',`#include <color_fragment>
      vec3 n=normalize(terrainNormal); vec2 uvw=terrainWorld.xz;
      float slope=1.0-clamp(n.y,0.0,1.0);
      float patches=texture2D(grassMap,uvw/135.0).g;
      float field=texture2D(grassMap,uvw/1250.0).g;
      vec3 grass=texture2D(grassMap,uvw/14.0).rgb * mix(0.78,1.22,patches) * mix(.86,1.14,field);
      vec3 rock=texture2D(rockMap,vec2(uvw.x+uvw.y*.37,terrainWorld.y+uvw.y*.22)/23.0).rgb;
      vec3 snow=texture2D(snowMap,uvw/21.0).rgb;
      float r=smoothstep(.11,.34,slope)+smoothstep(450.0,720.0,terrainWorld.y)*.35;
      float s=smoothstep(670.0,870.0,terrainWorld.y+patches*55.0)*(1.0-smoothstep(.22,.48,slope));
      float distanceFade=smoothstep(350.0,1900.0,length(cameraPosition-terrainWorld));
      grass=mix(grass,vec3(.135,.185,.055),distanceFade*.88);
      rock=mix(rock,vec3(.20,.17,.13),distanceFade*.88);
      diffuseColor.rgb=mix(mix(grass,rock,clamp(r,0.0,1.0)),snow,s);`);
  };
  material.customProgramCacheKey=()=> 'skyline-splat-v1'; return material;
}

export function createTerrain(scene,hills) {
  const eroded=erodedMountains(hills), material=splatMaterial();
  const heightAt=(x,z) => {
    const airport=Math.max(smooth(260,1050,Math.abs(x)),smooth(0,2400,Math.max(-3900-z,z-820,0)));
    // Keep the airport and the adjacent town on a common level surface.
    const town=1-(smooth(360,470,x)*(1-smooth(1450,1650,x))*smooth(-2400,-2200,z)*(1-smooth(250,450,z)));
    return Math.max(0,eroded(x,z)*airport*town);
  };
  const half=48, levels=[];
  for(let l=0;l<8;l++) {
    const step=8*2**l, n=half*2+1, geo=new THREE.BufferGeometry();
    geo.setAttribute('position',new THREE.BufferAttribute(new Float32Array(n*n*3),3));
    geo.setAttribute('normal',new THREE.BufferAttribute(new Float32Array(n*n*3),3));
    const mesh=new THREE.Mesh(geo,material); mesh.receiveShadow=l<3; mesh.frustumCulled=false; scene.add(mesh);
    levels.push({step,geo,mesh,cx:Infinity,cz:Infinity,innerX:Infinity,innerZ:Infinity});
  }
  function update(x,z) {
    for(let l=0;l<levels.length;l++) {
      const level=levels[l], {step,geo}=level, cx=Math.floor(x/(step*2))*step*2, cz=Math.floor(z/(step*2))*step*2;
      const inner=l?levels[l-1]:null;
      if(cx===level.cx&&cz===level.cz&&(!inner||(inner.cx===level.innerX&&inner.cz===level.innerZ))) continue;
      level.cx=cx; level.cz=cz; level.innerX=inner?.cx; level.innerZ=inner?.cz;
      const p=geo.attributes.position, n=half*2+1, indices=[];
      for(let j=0;j<n;j++) for(let i=0;i<n;i++) {
        const wx=cx+(i-half)*step,wz=cz+(j-half)*step, edge=Math.max(Math.abs(i-half),Math.abs(j-half));
        let h=heightAt(wx,wz);
        if(l<levels.length-1&&edge>half-4) {
          const coarse=step*2, ax=Math.floor(wx/coarse)*coarse, az=Math.floor(wz/coarse)*coarse, u=(wx-ax)/coarse,v=(wz-az)/coarse;
          const ch=THREE.MathUtils.lerp(THREE.MathUtils.lerp(heightAt(ax,az),heightAt(ax+coarse,az),u),THREE.MathUtils.lerp(heightAt(ax,az+coarse),heightAt(ax+coarse,az+coarse),u),v);
          h=THREE.MathUtils.lerp(h,ch,smooth(half-4,half,edge));
        }
        p.setXYZ(j*n+i,wx,h,wz);
        if(i<n-1&&j<n-1) {
          const mx=wx+step/2,mz=wz+step/2;
          if(inner&&Math.abs(mx-inner.cx)<half*inner.step&&Math.abs(mz-inner.cz)<half*inner.step) continue;
          const a=j*n+i; indices.push(a,a+n,a+1,a+1,a+n,a+n+1);
        }
      }
      p.needsUpdate=true; geo.setIndex(indices); geo.computeVertexNormals(); geo.computeBoundingSphere();
    }
  }
  return {heightAt,update};
}

const sunDirection = new THREE.Vector3(-.38,.26,-.89).normalize();

// Rayleigh and Mie phase functions for the sky, also sampled for the lighting map.
export function createAtmosphere(scene,renderer) {
  const skyMaterial=new THREE.ShaderMaterial({side:THREE.BackSide,depthWrite:false,
    uniforms:{sun:{value:sunDirection}},
    vertexShader:`varying vec3 direction; void main(){direction=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
    fragmentShader:`uniform vec3 sun; varying vec3 direction;
    void main(){vec3 d=normalize(direction); float mu=clamp(dot(d,sun),-1.0,1.0);
      float ray=0.75*(1.0+mu*mu); float g=0.76;
      float mie=(1.0-g*g)/pow(max(0.025,1.0+g*g-2.0*g*mu),1.5);
      float horizon=exp(-max(d.y,0.0)*5.0);
      vec3 blue=vec3(0.17,0.39,0.76)*ray;
      vec3 col=mix(blue,vec3(0.66,0.77,0.83),horizon*.78);
      col+=vec3(1.0,.78,.49)*min(mie*.045,2.5);
      col+=vec3(5.0,4.2,3.0)*smoothstep(.99965,.99988,mu);
      col=mix(vec3(.32,.42,.43),col,smoothstep(-.22,.015,d.y));
      gl_FragColor=vec4(col,1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`});
  const sky=new THREE.Mesh(new THREE.SphereGeometry(48000,32,16),skyMaterial);
  sky.frustumCulled=false; sky.renderOrder=-10; scene.add(sky);
  const w=256,h=128,data=new Uint16Array(w*h*4), direction=new THREE.Vector3();
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const phi=(x/w-.5)*Math.PI*2, theta=(y/h-.5)*Math.PI;
    direction.set(Math.cos(theta)*Math.cos(phi),Math.sin(theta),Math.cos(theta)*Math.sin(phi));
    const mu=direction.dot(sunDirection), horizon=Math.exp(-Math.max(0,direction.y)*5);
    const glow=Math.pow(Math.max(0,mu),160)*3+Math.pow(Math.max(0,mu),1800)*18;
    const skyMix=clamp((direction.y+.22)/.235,0,1);
    const rgb=[.17,.39,.76].map((v,i)=>THREE.MathUtils.lerp([.32,.42,.43][i],THREE.MathUtils.lerp(v,[.66,.77,.83][i],horizon*.78)+glow*[1,.78,.49][i],skyMix));
    const p=(y*w+x)*4; for(let c=0;c<3;c++) data[p+c]=THREE.DataUtils.toHalfFloat(rgb[c]); data[p+3]=THREE.DataUtils.toHalfFloat(1);
  }
  const map=new THREE.DataTexture(data,w,h,THREE.RGBAFormat,THREE.HalfFloatType);
  map.mapping=THREE.EquirectangularReflectionMapping; map.needsUpdate=true;
  const pmrem=new THREE.PMREMGenerator(renderer); const env=pmrem.fromEquirectangular(map);
  scene.environment=env.texture; scene.environmentIntensity=.65; map.dispose(); pmrem.dispose();
  scene.fog=new THREE.FogExp2(0xa8c6dd,.000045);
  return {update(camera){sky.position.copy(camera.position);},sunDirection};
}

// Soft volume proxies aligned with the sun near gaps in the mountain ridge.
export function createSunRays(scene,hills) {
  const material=new THREE.ShaderMaterial({transparent:true,depthWrite:false,side:THREE.DoubleSide,blending:THREE.AdditiveBlending,
    vertexShader:`varying vec3 local; varying vec3 nView; varying vec3 eye;
      void main(){local=position; vec4 p=modelViewMatrix*vec4(position,1.0); nView=normalize(normalMatrix*normal); eye=normalize(-p.xyz); gl_Position=projectionMatrix*p;}`,
    fragmentShader:`varying vec3 local; varying vec3 nView; varying vec3 eye;
      void main(){float edge=pow(abs(dot(normalize(nView),normalize(eye))),2.0);
        float ends=1.0-smoothstep(.12,.5,abs(local.y));
        gl_FragColor=vec4(1.0,.80,.48,edge*ends*.075);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`});
  const geo=new THREE.CylinderGeometry(.35,1,1,18,1,true), up=new THREE.Vector3(0,1,0);
  for(let i=0;i<Math.min(hills.length,16);i++) {
    const h=hills[i], ray=new THREE.Mesh(geo,material);
    ray.position.set(h.x-h.rx*.48,h.heightM*.8,h.z+h.rz*.3);
    ray.quaternion.setFromUnitVectors(up,sunDirection); ray.scale.set(45+(i%3)*16,600,45+(i%3)*16); scene.add(ray);
  }
}

// A small road tile solver. Adjacent tiles must agree on their shared exits.
export function createStreetDistrict(scene) {
  const random=randomSource(171), group=new THREE.Group(); scene.add(group);
  const asphalt=new THREE.MeshStandardMaterial({color:0x474b4c,roughness:.95});
  const paint=new THREE.MeshStandardMaterial({color:0xc7bd8b,roughness:1});
  const paving=new THREE.MeshStandardMaterial({color:0x85867c,roughness:1});
  const tile=44, width=22, depth=36, nx=22,nz=28, masks=new Uint8Array(nx*nz);
  // Start with all 16 possible connection masks. Propagate edge constraints after each choice.
  const dirs=[[0,-1,1,4],[1,0,2,8],[0,1,4,1],[-1,0,8,2]];
  const domains=Array.from({length:nx*nz},()=>Array.from({length:16},(_,i)=>i));
  const queue=[];
  for(let z=0;z<nz;z++) for(let x=0;x<nx;x++) {
    const i=z*nx+x;
    domains[i]=domains[i].filter(m=>m!==0&&dirs.every(([dx,dz,bit])=>x+dx>=0&&x+dx<nx&&z+dz>=0&&z+dz<nz || !(m&bit)));
  }
  function propagate() {
    while(queue.length) {
      const i=queue.pop(), x=i%nx,z=Math.floor(i/nx);
      for(const [dx,dz,bit,opposite] of dirs) {
        const xx=x+dx,zz=z+dz; if(xx<0||xx>=nx||zz<0||zz>=nz) continue;
        const j=zz*nx+xx, before=domains[j].length;
        const canOn=domains[i].some(m=>m&bit), canOff=domains[i].some(m=>!(m&bit));
        domains[j]=domains[j].filter(m=>(m&opposite)?canOn:canOff);
        if(domains[j].length!==before) queue.push(j);
      }
    }
  }
  // Retry a deterministic collapse if a tile becomes impossible.
  const initial=domains.map(d=>d.slice());
  let solved=false;
  for(let attempt=0;attempt<12&&!solved;attempt++) {
    for(let i=0;i<domains.length;i++) domains[i]=initial[i].slice();
    while(true) {
      let best=-1,score=Infinity;
      for(let i=0;i<domains.length;i++) if(domains[i].length>1) {const s=domains[i].length+random()*.9; if(s<score){score=s;best=i;}}
      if(best<0) {solved=domains.every(d=>d.length===1);break;}
      const choices=domains[best], weighted=choices.flatMap(m=>{const count=[1,2,4,8].filter(b=>m&b).length;return Array(count===2?4:count===3?2:1).fill(m);});
      domains[best]=[weighted[Math.floor(random()*weighted.length)]];queue.push(best);propagate();
      if(domains.some(d=>!d.length)) break;
    }
  }
  if(!solved) return group;
  const cube=new THREE.BoxGeometry(1,1,1), dummy=new THREE.Object3D(), batches=new Map();
  function block(x,y,z,w,h,d,material) {
    if(!batches.has(material)) batches.set(material,[]);
    batches.get(material).push([x,y,z,w,h,d]);
  }
  // A window shader traces the view ray into a virtual room behind each pane.
  const windowMat=new THREE.MeshStandardMaterial({color:0x728f9c,roughness:.23,metalness:.12});
  windowMat.onBeforeCompile=s=>{
    s.vertexShader=s.vertexShader.replace('#include <common>','#include <common>\nvarying vec3 roomPos; varying vec3 roomEye; varying vec3 roomFace;')
      .replace('#include <project_vertex>',`#include <project_vertex>
        vec4 wp=modelMatrix*instanceMatrix*vec4(position,1.0);
        roomPos=wp.xyz; roomEye=cameraPosition-wp.xyz; roomFace=normal;`);
    s.fragmentShader=s.fragmentShader.replace('#include <common>','#include <common>\nvarying vec3 roomPos; varying vec3 roomEye; varying vec3 roomFace;')
      .replace('#include <color_fragment>',`#include <color_fragment>
        bool side=abs(roomFace.x)>.5;
        float facing=side?roomFace.x:roomFace.z;
        float u=side?roomPos.z:roomPos.x;
        vec3 ray=normalize(-roomEye);
        vec3 localRay=vec3(side?ray.z:ray.x,ray.y,(side?ray.x:ray.z)*(-facing));
        vec3 p=vec3(fract(u/3.2),fract(roomPos.y/3.0),0.0);
        vec3 inv=1.0/(localRay+vec3(.00001));
        vec3 bound=vec3(localRay.x>0.0?1.0:0.0,localRay.y>0.0?1.0:0.0,1.0);
        vec3 hits=(bound-p)*inv; float t=min(hits.z,min(hits.x,hits.y));
        vec3 hit=p+localRay*max(t,0.0);
        float back=step(hits.z,min(hits.x,hits.y));
        float floorFace=step(hits.y,min(hits.x,hits.z))*step(localRay.y,0.0);
        float room=fract(sin(dot(floor(vec2(u/3.2,roomPos.y/3.0)),vec2(12.9898,78.233)))*43758.54);
        vec3 interior=mix(vec3(.045,.06,.07),vec3(.22,.16,.09),room*.8);
        interior*=mix(.68,1.0,back); interior=mix(interior,vec3(.095,.073,.05),floorFace);
        float desk=back*step(.22,hit.x)*step(hit.x,.75)*step(.17,hit.y)*step(hit.y,.32);
        interior=mix(interior,vec3(.12,.095,.065),desk);
        diffuseColor.rgb=mix(interior,vec3(.19,.31,.39),.32);`);
  };
  windowMat.customProgramCacheKey=()=> 'skyline-room-v1';
  const walls=[0xa39783,0x9b9c92,0xb5a48f,0x818d90].map(color=>new THREE.MeshStandardMaterial({color,roughness:.85}));
  const roof=new THREE.MeshStandardMaterial({color:0x555e60,roughness:.9});
  for(let z=0;z<nz;z++) for(let x=0;x<nx;x++) {
    const i=z*nx+x, m=masks[i]=domains[i][0], wx=490+x*tile, wz=200-z*tile;
    block(wx,.025,wz,width,.05,width,asphalt);
    for(const [dx,dz,bit] of dirs) if(m&bit) {
      block(wx+dx*tile/4,.025,wz-dz*tile/4,dx?tile/2:width,.05,dz?tile/2:width,asphalt);
      for(let k=0;k<2;k++) block(wx+dx*(5+k*8),.057,wz-dz*(5+k*8),dx?3:.28,.012,dz?3:.28,paint);
    }
    // A block occupies the corner outside the road lanes.
    const bx=wx+16,bz=wz-16, h=6+Math.floor(random()*7)*3;
    block(bx,.12,bz,17,.24,17,paving);
    block(bx,h/2+.24,bz,13,h,13,walls[Math.floor(random()*walls.length)]);
    block(bx,h+.4,bz,14,.5,14,roof);
    for(let floor=1;floor<Math.floor(h/3);floor++) {
      const y=floor*3+1.2;
      for(const side of [-1,1]) {
        block(bx,y,bz+side*6.53,10,1.5,.035,windowMat);
        block(bx+side*6.53,y,bz,.035,1.5,10,windowMat);
      }
    }
  }
  for(const [material,items] of batches) {
    const mesh=new THREE.InstancedMesh(cube,material,items.length);
    items.forEach(([x,y,z,w,h,d],i)=>{dummy.position.set(x,y,z);dummy.scale.set(w,h,d);dummy.updateMatrix();mesh.setMatrixAt(i,dummy.matrix);});
    mesh.receiveShadow=true; mesh.castShadow=walls.includes(material); group.add(mesh);
  }
  return group;
}

export function createFlightEffects(scene,aircraft) {
  const jet=new THREE.Group(); aircraft.add(jet); jet.visible=false;
  const skin=new THREE.MeshStandardMaterial({color:0x82959f,metalness:.65,roughness:.32});
  const dark=new THREE.MeshStandardMaterial({color:0x263743,metalness:.55,roughness:.4});
  const glass=new THREE.MeshStandardMaterial({color:0x31556b,metalness:.55,roughness:.15});
  function part(geometry,material,x,y,z) {
    const m=new THREE.Mesh(geometry,material); m.position.set(x,y,z); m.castShadow=true; jet.add(m); return m;
  }
  const body=part(new THREE.SphereGeometry(1,24,16),skin,0,.12,-.1); body.scale.set(.68,.54,4.55);
  const nose=part(new THREE.ConeGeometry(.49,1.8,20),skin,0,.12,-4.0); nose.rotation.x=-Math.PI/2;
  const canopy=part(new THREE.SphereGeometry(1,20,12),glass,0,.47,-2.2); canopy.scale.set(.39,.42,1.02);
  function wing(points,y,material) {
    const shape=new THREE.Shape(); shape.moveTo(points[0][0],-points[0][1]);
    for(const [x,z] of points.slice(1)) shape.lineTo(x,-z); shape.closePath();
    const m=new THREE.Mesh(new THREE.ExtrudeGeometry(shape,{depth:.075,bevelEnabled:false}),material);
    m.rotation.x=-Math.PI/2;m.position.y=y;m.castShadow=true;jet.add(m);
  }
  wing([[-.4,-2],[-4.9,1.1],[-4.4,1.8],[-.45,.9],[.45,.9],[4.4,1.8],[4.9,1.1],[.4,-2]],.05,skin);
  wing([[-.3,2.2],[-2,3.6],[-1.8,4.1],[0,3.6],[1.8,4.1],[2,3.6],[.3,2.2]],.13,skin);
  const fin=part(new THREE.BoxGeometry(.12,1.45,1.15),skin,0,.82,3.1);fin.rotation.x=-.32;
  const nozzle=part(new THREE.CylinderGeometry(.42,.48,.65,20,1,true),dark,0,.1,4.05);nozzle.rotation.x=Math.PI/2;
  const jetGear=new THREE.Group();jet.add(jetGear);
  const tire=new THREE.MeshStandardMaterial({color:0x20262a,roughness:.95});
  for(const [x,z] of [[-.9,.65],[.9,.65],[0,-2.9]]) {
    const leg=new THREE.Mesh(new THREE.CylinderGeometry(.065,.065,.55,8),dark);
    leg.position.set(x,-.29,z);jetGear.add(leg);
    const wheel=new THREE.Mesh(new THREE.CylinderGeometry(.31,.31,.18,14),tire);
    wheel.rotation.z=Math.PI/2;wheel.position.set(x,-.61,z);jetGear.add(wheel);
  }
  const flame=new THREE.Group();flame.position.set(0,.1,4.35);jet.add(flame);
  const glow=new THREE.MeshBasicMaterial({color:0x68baff,transparent:true,opacity:.66,blending:THREE.AdditiveBlending,depthWrite:false});
  const core=new THREE.Mesh(new THREE.ConeGeometry(.4,3.8,18),glow);core.rotation.x=Math.PI/2;core.position.z=1.9;flame.add(core);
  const diamonds=[];
  for(let i=0;i<5;i++) {
    const m=new THREE.Mesh(new THREE.OctahedronGeometry(1,1),new THREE.MeshBasicMaterial({color:i<2?0xd7f2ff:0x62aaff,transparent:true,opacity:.78-i*.09,blending:THREE.AdditiveBlending,depthWrite:false,wireframe:false}));
    m.scale.set(.35-i*.039,.35-i*.039,.44);m.position.z=.45+i*.69;flame.add(m);diamonds.push(m);
  }
  const light=new THREE.PointLight(0x70baff,0,12,2);light.position.z=4.6;jet.add(light);
  const vortexGroup=new THREE.Group(); scene.add(vortexGroup);
  const trails=[];
  for(const side of [-1,1]) {
    const mat=new THREE.MeshBasicMaterial({color:0xe8f4ff,transparent:true,opacity:0,depthWrite:false,side:THREE.DoubleSide});
    const mesh=new THREE.Mesh(new THREE.BufferGeometry(),mat);vortexGroup.add(mesh);trails.push({side,mesh,points:[]});
  }
  const previous=new THREE.Vector3(), tip=new THREE.Vector3();let lastTime=0;
  function update(state,isJet,dt) {
    jet.visible=isJet;
    const gear=clamp(state.gearBlend??(state.gearDown?1:0),0,1);
    jetGear.visible=gear>.015;jetGear.position.y=(1-gear)*.5;
    const burn=isJet?smooth(.72,.98,state.throttle):0;
    flame.visible=burn>.01;flame.scale.set(.65+burn*.35,.65+burn*.35,Math.max(.01,burn));light.intensity=burn*12;
    for(let i=0;i<diamonds.length;i++) diamonds[i].rotation.z=state.elapsed*(1+i*.2);
    aircraft.updateMatrixWorld(true);
    const strength=smooth(28,72,state.airspeed)*(.18+.82*Math.min(1,Math.abs(state.pitch)+Math.abs(state.roll)*.65));
    vortexGroup.visible=!state.grounded&&state.viewMode==='exterior'&&strength>.08;
    if(!vortexGroup.visible) {for(const t of trails)t.points.length=0;return;}
    const now=state.elapsed;
    for(const t of trails) {
      tip.set(t.side*(isJet?4.7:6.25),.18,isJet?1.35:.1).applyMatrix4(aircraft.matrixWorld);
      if(t.points.length&&tip.distanceTo(t.points[0])>30) t.points.length=0;
      if(!t.points.length||tip.distanceTo(t.points[0])>1.1) t.points.unshift(tip.clone());
      if(t.points.length>32)t.points.length=32;
      const p=t.points, verts=[],indices=[];
      for(let i=0;i<p.length;i++) {
        const r=(1-i/p.length)*(.12+strength*.15), a=p[i];
        verts.push(a.x-r,a.y,a.z,a.x+r,a.y,a.z, a.x,a.y-r,a.z,a.x,a.y+r,a.z);
        if(i>0){const k=i*4;indices.push(k-4,k-3,k,k-3,k+1,k,k-2,k-1,k+2,k-1,k+3,k+2);}
      }
      const g=t.mesh.geometry;g.dispose();const next=new THREE.BufferGeometry();next.setIndex(indices);next.setAttribute('position',new THREE.Float32BufferAttribute(verts,3));t.mesh.geometry=next;t.mesh.material.opacity=strength*.48;
    }
  }
  return {update,jet};
}
