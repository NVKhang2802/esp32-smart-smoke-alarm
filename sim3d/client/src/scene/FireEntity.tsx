import { useMemo, useRef } from 'react'
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import { Group, ShaderMaterial } from 'three'
import type { SimFire } from '../types/sim'

// Each point is a camera-facing, soft particle drawn without loading any texture.
const vertex = `
  uniform float uTime; uniform float uPower; uniform float uPixels;
  varying float vAlpha;
  void main(){
    float t=fract(uTime*(0.20+position.x*0.09)+position.z);
    float angle=6.283185*(position.y+t*0.21);
    float spread=(0.03+t*t*0.46)*(0.45+uPower);
    vec3 puff=vec3(cos(angle)*spread,0.10+t*(0.7+uPower*3.2),sin(angle)*spread);
    vec4 mv=modelViewMatrix*vec4(puff,1.);
    gl_Position=projectionMatrix*mv;
    gl_PointSize=clamp((0.08+t*0.34)*(0.55+uPower)*uPixels/max(0.5,-mv.z),2.,96.);
    vAlpha=0.38*smoothstep(0.,0.14,t)*(1.-smoothstep(0.64,1.,t));
  }`
const fragment = `
  varying float vAlpha;
  void main(){float r=length(gl_PointCoord-0.5)*2.;
    if(r>=1.)discard;
    gl_FragColor=vec4(0.65,0.68,0.70,vAlpha*(1.-smoothstep(0.13,1.,r)));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`
const CAP = 24
const seeds = new Float32Array(Array.from({length:CAP},(_,i)=>[
  ((i*7+3)%CAP)/CAP,((i*17+5)%CAP)/CAP,(i*13%CAP)/CAP,
]).flat())

export type PickProps = {
  selected: boolean
  previewPos: {x:number;z:number} | null
  onStartDrag?: (e: ThreeEvent<PointerEvent>, anchor: {x:number;z:number}) => void
}
export function FireEntity({fire,motion,speed,selected,previewPos,onStartDrag}: PickProps & {
  fire:SimFire;motion:boolean;speed:number
}) {
  const flame=useRef<Group>(null), smoke=useRef<ShaderMaterial>(null), elapsed=useRef(0)
  const {size,gl}=useThree()
  const uniforms=useMemo(()=>({uTime:{value:0},uPower:{value:0},uPixels:{value:800}}),[])
  // These saturating curves only choose a glyph's size and budget, never a station state.
  const h=Math.min(1,Math.sqrt(Math.max(0,fire.heat)/120))
  const s=Math.min(1,Math.sqrt(Math.max(0,fire.smoke)/1000))
  const count=fire.smoke>0?Math.max(1,Math.ceil(CAP*s)):0
  useFrame((_,dt)=>{
    if(motion)elapsed.current+=Math.min(dt,0.10)*speed
    const t=elapsed.current
    if(flame.current){
      flame.current.scale.set(0.24+h*0.65, (0.27+h*1.10)*(1+0.065*Math.sin(t*8.3)),0.24+h*0.65)
      flame.current.rotation.z=0.07*Math.sin(t*4.7)
    }
    if(smoke.current) {
      uniforms.uTime.value=t;uniforms.uPower.value=s;uniforms.uPixels.value=size.height*gl.getPixelRatio()
    }
  })
  return <group position={[previewPos?.x ?? fire.x,0,previewPos?.z ?? fire.z]}>
    {onStartDrag && <mesh name={'pick-fire '+fire.id} position={[0,0.62,0]}
      onPointerDown={e=>onStartDrag(e,fire)}>
      <cylinderGeometry args={[0.42,0.52,1.24,12]}/>
      <meshBasicMaterial transparent opacity={0} colorWrite={false} depthWrite={false}/>
    </mesh>}
    {selected && <mesh position={[0,0.055,0]} rotation={[-Math.PI/2,0,0]}>
      <ringGeometry args={[0.53,0.61,48]}/><meshBasicMaterial color="#ffd486" toneMapped={false}/>
    </mesh>}
    {h>0 && <group ref={flame}>
      <mesh position={[0,0.47,0]} rotation={[0,0,-0.07]}>
        <coneGeometry args={[0.48,0.94,7]}/><meshBasicMaterial color="#ff6a28" toneMapped={false}/>
      </mesh>
      <mesh position={[0.10,0.25,0.16]} rotation={[0.03,0,0.19]}>
        <coneGeometry args={[0.29,0.50,6]}/><meshBasicMaterial color="#ffd173" toneMapped={false}/>
      </mesh>
      <mesh position={[-0.2,0.37,-0.05]} rotation={[0,0,-0.22]}>
        <coneGeometry args={[0.24,0.71,5]}/><meshBasicMaterial color="#f88a38" toneMapped={false}/>
      </mesh>
    </group>}
    {h>0 && <pointLight position={[0,0.45,0]} color="#ff873d" intensity={h*1.8} distance={3.3} decay={2}/>}
    {count>0 && <points frustumCulled={false}>
      <bufferGeometry drawRange={{start:0,count}}>
        <bufferAttribute attach="attributes-position" args={[seeds,3]}/>
      </bufferGeometry>
      <shaderMaterial ref={smoke} vertexShader={vertex} fragmentShader={fragment} uniforms={uniforms}
        transparent depthWrite={false} />
    </points>}
  </group>
}
