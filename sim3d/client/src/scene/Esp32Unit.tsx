import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useFrame } from '@react-three/fiber'
import { CanvasTexture, Group, Mesh, MeshBasicMaterial, SRGBColorSpace } from 'three'
import type { ToolMode } from './interaction'
import type { SimPhysicsRoom, SimStation } from '../types/sim'

const colors: Record<string,string> = {
  SAFE:'#10b981', WARNING:'#f59e0b', ALARM:'#ef4444', COOLDOWN:'#0ea5e9', FAULT:'#8b5cf6', OFFLINE:'#64748b',
}
const neutral = '#64748b'
const read = (n: number | null | undefined) => n == null ? 'N/A' : String(n)
type V = [number,number,number]
function Solid({ p,s,c }: {p:V; s:V; c:string}) {
  return <mesh position={p} castShadow receiveShadow><boxGeometry args={s} />
    <meshStandardMaterial color={c} metalness={0.15} roughness={0.60}/></mesh>
}
function Disc({p,r,c}: {p:V;r:number;c:string}) {
  return <mesh position={p} rotation={[Math.PI/2,0,0]}>
    <cylinderGeometry args={[r,r,0.065,14]}/><meshStandardMaterial color={c} roughness={0.53}/></mesh>
}
function Wire({x1,x2,y,cut,c,tag,canToggle,onToggle}: {
  x1:number;x2:number;y:number;cut:boolean;c:string;tag:string;canToggle:boolean;onToggle:()=>void
}) {
  const [hover,setHover]=useState(false)
  useEffect(()=>{if(!canToggle)setHover(false)},[canToggle])
  const midpoint=(x1+x2)/2
  return <group>
    {canToggle && <mesh name={'wire '+tag} position={[midpoint,y,0.16]}
      onPointerOver={e=>{e.stopPropagation();setHover(true)}}
      onPointerOut={()=>setHover(false)}
      onPointerDown={e=>{if(e.button===0)e.stopPropagation()}}
      onClick={e=>{e.stopPropagation();if(e.button===0 && e.delta<=4)onToggle()}}>
      <boxGeometry args={[Math.abs(x2-x1)+0.08,0.18,0.21]}/>
      <meshBasicMaterial color={cut?'#ff806d':'#c6f469'} transparent opacity={hover?0.54:0.17}
        depthWrite={false} toneMapped={false}/>
    </mesh>}
    {cut ? <>{[x1,x2].map(v=><group key={v}>
      <Solid p={[(v+midpoint+(v<midpoint?-0.06:0.06))/2,y+(v<midpoint?-0.025:0.025),0.13]}
        s={[Math.abs(midpoint-v)-0.06,0.029,0.030]} c={c}/>
      <Disc p={[midpoint+(v<midpoint?-0.08:0.08),y+(v<midpoint?-0.025:0.025),0.13]} r={0.042} c="#fa534b"/>
    </group>)}</> : <Solid p={[midpoint,y,0.13]} s={[Math.abs(x2-x1),0.029,0.030]} c={c}/>}
  </group>
}
const Hud = memo(function Hud({id,state,phase,ppm,temp,muted,online}:{
  id:string;state:string;phase:string;ppm:number|null|undefined;temp:number|null|undefined;muted:boolean;online:boolean|undefined
}) {
  const texture=useMemo(()=>{
    const c=document.createElement('canvas'); c.width=704;c.height=147
    const ctx=c.getContext('2d')
    if(ctx){
      const accent=colors[state]??neutral
      ctx.fillStyle='#112630';ctx.fillRect(0,0,c.width,c.height)
      ctx.strokeStyle='#54717d';ctx.lineWidth=3;ctx.strokeRect(2,2,c.width-4,c.height-4)
      ctx.fillStyle=accent;ctx.fillRect(0,0,11,c.height)
      ctx.textBaseline='middle';ctx.font='bold 38px system-ui';ctx.fillStyle='#eff7f7';ctx.fillText(id,27,45)
      ctx.fillStyle=accent;ctx.font='bold 31px ui-monospace, monospace';ctx.fillText(state,169,45,278)
      ctx.font='bold 23px system-ui';ctx.textAlign='right';ctx.fillStyle='#aec3c7'
      ctx.fillText(online===false?'MẤT WI-FI':phase+' · UTC+7',675,43,213)
      ctx.fillStyle='#6a838d';ctx.fillRect(27,78,646,2)
      ctx.textAlign='left';ctx.fillStyle='#daf1f1';ctx.font='30px ui-monospace, monospace'
      ctx.fillText(read(ppm)+' ppm   /   '+read(temp)+' °C',27,112,muted?495:650)
      if(muted){ctx.textAlign='right';ctx.fillStyle='#58e5a7';ctx.font='bold 22px system-ui';ctx.fillText('✓ MUTE',676,112)}
    }
    const t=new CanvasTexture(c); t.colorSpace=SRGBColorSpace;return t
  },[id,state,phase,ppm,temp,muted,online])
  useEffect(()=>()=>texture.dispose(),[texture])
  return <sprite position={[0,1.50,0.01]} scale={[4.35,0.91,1]} renderOrder={3}>
    <spriteMaterial map={texture} transparent depthWrite={false} depthTest={false} toneMapped={false}/>
  </sprite>
})
export function Esp32Unit({room,station,phase,motion,speed,tool,isDragging,onToggleWire,onPressButton}:{
  room:SimPhysicsRoom; station:SimStation|undefined; phase:string; motion:boolean; speed:number;
  tool:ToolMode; isDragging:boolean; onToggleWire:(deviceId:string,sensor:'mq2'|'dht',cut:boolean)=>void
  onPressButton:(deviceId:string)=>void
}) {
  const rotor=useRef<Group>(null), button=useRef<Mesh>(null), wave=useRef<Mesh>(null)
  const status=useRef<MeshBasicMaterial>(null), evac=useRef<MeshBasicMaterial>(null), waveMat=useRef<MeshBasicMaterial>(null)
  const pulse=useRef(0), pushed=useRef(0)
  const o=station?.oracle
  const state=o?.state??'UNKNOWN'
  const sounding=o?.buzzer===true && o.hz>0
  useFrame((_,dt)=>{
    if(motion){pulse.current+=Math.min(dt,0.08)*speed;if(rotor.current && o?.fan===true)rotor.current.rotation.z-=dt*speed*7}
    const t=pulse.current,blink=0.62+0.38*Math.cos(t*5)
    if(status.current)status.current.opacity=state==='ALARM'&&motion?blink:1
    if(evac.current)evac.current.opacity=o?.evac===true?(motion?blink:1):0.18
    if(wave.current && waveMat.current && sounding){
      const p=motion?(t*1.8)%1:0.4
      wave.current.scale.setScalar(1+p*1.9);waveMat.current.opacity=1-p
    }
    pushed.current=Math.max(0,pushed.current-dt)
    if(button.current)button.current.position.z=pushed.current>0?0.225:0.271
  })
  return <group position={[room.sensorX,2.1,room.sensorZ]}>
    <Solid p={[0,0,-0.007]} s={[1.00,0.74,0.16]} c="#304752"/>
    <Solid p={[0,0,0.118]} s={[0.89,0.63,0.12]} c="#9db0b2"/>
    <Solid p={[-0.16,-0.01,0.193]} s={[0.37,0.32,0.038]} c="#326961"/>
    <Solid p={[-0.19,0.02,0.219]} s={[0.22,0.20,0.03]} c="#657679"/>
    {[-1,1].flatMap(x=>[-1,1].map(y=><Disc key={x+':'+y} p={[x*0.37,y*0.23,0.181]} r={0.033} c="#50616a"/>))}
    <mesh position={[-0.24,0.25,0.207]}><sphereGeometry args={[0.068,10,8]}/>
      <meshBasicMaterial ref={status} color={colors[state]??neutral} transparent toneMapped={false}/></mesh>
    <mesh position={[0.02,0.25,0.207]}><sphereGeometry args={[0.048,9,6]}/>
      <meshBasicMaterial ref={evac} color="#f97316" transparent toneMapped={false}/></mesh>
    {o?.muted===true && <Disc p={[0.19,0.25,0.212]} r={0.042} c="#48ee98"/>}
    <Disc p={[0.21,-0.06,0.191]} r={0.135} c="#31434a"/>
    <mesh ref={button} name={'pressButton '+room.deviceId} position={[0.21,-0.06,0.271]}
      rotation={[Math.PI/2,0,0]} onPointerDown={e=>{if(e.button===0)e.stopPropagation()}} onClick={e=>{
        e.stopPropagation()
        if(!station || isDragging || e.button!==0 || e.delta>4)return
        pushed.current=0.16
        onPressButton(room.deviceId)
      }}>
      <cylinderGeometry args={[0.112,0.119,0.085,14]}/>
      <meshStandardMaterial color="#e1af5e" roughness={0.45}/>
    </mesh>
    <Wire x1={-0.91} x2={-0.46} y={0.07} cut={room.wires.mq2} c="#e5a358"
      tag={room.deviceId+' MQ-2'} canToggle={!!station && tool==='cutter' && !isDragging}
      onToggle={()=>onToggleWire(room.deviceId,'mq2',!room.wires.mq2)}/>
    <Wire x1={0.45} x2={0.89} y={-0.13} cut={room.wires.dht} c="#58b5b2"
      tag={room.deviceId+' DHT22'} canToggle={!!station && tool==='cutter' && !isDragging}
      onToggle={()=>onToggleWire(room.deviceId,'dht',!room.wires.dht)}/>
    <Solid p={[-1.1,0.06,0.07]} s={[0.43,0.48,0.12]} c="#397f79"/>
    <Disc p={[-1.1,0.07,0.19]} r={0.18} c="#b9bfbb"/>
    {[-1,0,1].map(i=><Solid key={i} p={[-1.1+i*0.075,0.07,0.234]} s={[0.018,0.225,0.012]} c="#687d80"/>)}
    <Solid p={[1.03,-0.12,0.10]} s={[0.31,0.47,0.16]} c="#c9dedf"/>
    {[-1,0,1].map(i=><Solid key={i} p={[1.03,i*0.087-0.12,0.189]} s={[0.205,0.027,0.012]} c="#547681"/>)}
    <group position={[-1.85,0.03,0.13]}>
      <Solid p={[0,0,0]} s={[0.77,0.77,0.13]} c="#536a72"/>
      <Disc p={[0,0,0.11]} r={0.34} c="#293b46"/>
      <group ref={rotor} position={[0,0,0.18]}>
        {[0,1,2,3].map(i=><group key={i} rotation={[0,0,i*Math.PI/2]}>
          <mesh position={[0.045,0.16,0]} rotation={[0,0,-0.25]} scale={[0.096,0.17,0.035]}>
            <sphereGeometry args={[1,8,5]}/><meshStandardMaterial color="#b4c9c8"/></mesh>
        </group>)}<Disc p={[0,0,0.032]} r={0.069} c="#d2af75"/>
      </group>
    </group>
    <group position={[1.66,0.04,0.14]}>
      <Disc p={[0,0,0]} r={0.218} c="#36434c"/><Disc p={[0,0,0.052]} r={0.126} c="#6b7d81"/>
      <mesh ref={wave} visible={sounding} position={[0,0,0.112]}>
        <ringGeometry args={[0.195,0.215,24]}/><meshBasicMaterial ref={waveMat} color="#ffcb80" transparent depthWrite={false}/>
      </mesh>
    </group>
    <Hud id={room.roomId} state={state} phase={phase} ppm={o?.ppm} temp={o?.temp} muted={o?.muted===true} online={station?.online}/>
  </group>
}
