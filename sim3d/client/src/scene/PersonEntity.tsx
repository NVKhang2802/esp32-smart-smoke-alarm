import { useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import { Group } from 'three'
import type { SimPerson } from '../types/sim'

function Limb({side,leg}:{side:number;leg?:boolean}) {
  const width=leg?0.084:0.066,height=leg?0.42:0.36
  return <group position={[side*(leg?0.112:0.233),leg?0.63:1.11,0]}>
    <mesh position={[0,-height*0.45,0]} castShadow>
      <capsuleGeometry args={[width,height*0.64,2,6]}/>
      <meshStandardMaterial color={leg?'#334e61':'#d39e79'} roughness={0.88}/>
    </mesh>
    {leg && <mesh position={[0,-0.51,0.05]} castShadow>
      <boxGeometry args={[0.17,0.12,0.27]}/><meshStandardMaterial color="#253746"/>
    </mesh>}
  </group>
}
export function PersonEntity({person,motion,speed}:{person:SimPerson;motion:boolean;speed:number}) {
  const figure=useRef<Group>(null), body=useRef<Group>(null), l=useRef<Group>(null),r=useRef<Group>(null)
  const init=useRef<[number,number,number]>([person.x,0,person.z]), phase=useRef(0)
  useFrame((_,dt)=>{
    if(!figure.current)return
    const pos=figure.current.position,dx=person.x-pos.x,dz=person.z-pos.z
    const moving=Math.hypot(dx,dz)>0.008
    const follow=motion?1-Math.exp(-dt*12):1
    if(moving)figure.current.rotation.y=Math.atan2(dx,dz)
    pos.x+=dx*follow;pos.z+=dz*follow
    const running=person.state==='evacuating', walking=person.state==='returning'
    if(motion && (running||walking))phase.current+=dt*(running?12:6.4)*speed
    const gait=motion && (running||walking)?Math.sin(phase.current)*(running?0.55:0.31):0
    if(l.current)l.current.rotation.x=gait
    if(r.current)r.current.rotation.x=-gait
    if(body.current)body.current.position.y=Math.abs(gait)*0.08
  })
  if(!person.visible)return null
  return <group ref={figure} position={init.current}>
    <group ref={body}>
      <mesh position={[0,0.94,0]} scale={[1,1,0.75]} castShadow>
        <capsuleGeometry args={[0.218,0.28,3,8]}/><meshStandardMaterial color="#e9b869" roughness={0.84}/></mesh>
      <mesh position={[0,0.96,0.164]}><boxGeometry args={[0.32,0.055,0.015]}/>
        <meshStandardMaterial color="#e1d7a8" /></mesh>
      <mesh position={[0,1.40,0]} castShadow><sphereGeometry args={[0.155,10,7]}/>
        <meshStandardMaterial color="#ca9675"/></mesh>
      <mesh position={[0,1.48,0.006]} scale={[1,0.6,1.06]} castShadow>
        <sphereGeometry args={[0.167,10,6]}/><meshStandardMaterial color="#e3d9b8"/></mesh>
      <group ref={l} position={[0,0.63,0]}><group position={[0,-0.63,0]}>
        <Limb side={-1} leg/><Limb side={1}/></group></group>
      <group ref={r} position={[0,0.63,0]}><group position={[0,-0.63,0]}>
        <Limb side={1} leg/><Limb side={-1}/></group></group>
    </group>
  </group>
}
