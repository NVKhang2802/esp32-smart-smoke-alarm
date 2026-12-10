import { Component, type ReactNode, type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import { CanvasTexture, MOUSE, PerspectiveCamera, Plane, Raycaster, SRGBColorSpace, Vector2, Vector3 } from 'three'
import { clampCameraTarget, clampFloorPoint, DEFAULT_CAMERA_POS, DEFAULT_CAMERA_TARGET, roomIdFromX, type ToolMode, type Selection, type DragPreview } from './interaction'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { SimSnapshot } from '../types/sim'
import { RoomsArchitecture } from './RoomsArchitecture'
import { CelestialSky, NeutralLighting } from './CelestialSky'
import { Esp32Unit } from './Esp32Unit'
import { FireEntity } from './FireEntity'
import { PersonEntity } from './PersonEntity'

type Props = {
  snapshot: SimSnapshot | null
  connected: boolean
  tool: ToolMode
  selection: Selection
  panActive: boolean
  resetViewSignal: number
  celestialEnabled: boolean
  animateSky: boolean
  personIdleRoam: boolean
  onSelect: (selection: Selection) => void
  onPlaceFire: (x:number,z:number) => void
  onPlacePerson: (x:number,z:number) => void
  onCommitMove: (kind:'fire'|'person',id:string,x:number,z:number) => void
  onToggleWire: (deviceId:string,sensor:'mq2'|'dht',cut:boolean) => void
  onPressButton: (deviceId: string) => void
}

function Unavailable() {
  return <div role="status" style={{ padding: '2rem', color: '#cadce5', background: '#10212b' }}>
    <strong>Không mở được khung 3D.</strong><br />
    WebGL 2 chưa sẵn sàng. Bạn vẫn có thể xem số liệu và thao tác ở bảng trạm.
  </div>
}
class GraphicsBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? <Unavailable /> : this.props.children }
}

type RigProps={
  control:MutableRefObject<OrbitControls|null>; panActive:boolean; resetViewSignal:number
  editBlocked:MutableRefObject<boolean>; cancelEdits:()=>void
}
function bindButtons(c:OrbitControls,pan:boolean) {
  c.mouseButtons.LEFT=pan?MOUSE.PAN:MOUSE.ROTATE
  c.mouseButtons.RIGHT=pan?MOUSE.ROTATE:MOUSE.PAN
}
function keepInBounds(c:OrbitControls) {
  const p=c.target, next=clampCameraTarget(p.x,p.z)
  if(p.x===next.x && p.y===next.y && p.z===next.z)return
  // Translate both endpoints equally: no change in viewing direction or distance.
  const eye=c.object.position
  eye.set(eye.x+next.x-p.x,eye.y+next.y-p.y,eye.z+next.z-p.z)
  p.set(next.x,next.y,next.z)
  c.object.updateMatrixWorld()
}
function CameraRig({control,panActive,resetViewSignal,editBlocked,cancelEdits}:RigProps) {
  const {camera,gl,size}=useThree()
  const mode=useRef(panActive), handoff=useRef<((ctrl:boolean)=>void)|null>(null)
  useLayoutEffect(()=>{
    mode.current=panActive
    if(control.current)bindButtons(control.current,panActive)
    if(panActive)handoff.current?.(false)
  },[panActive,control])
  useLayoutEffect(()=>{
    // Replacing the controls on an explicit reset also discards unfinished damping,
    // pending pointer deltas and zoom. Never recreate them on ordinary snapshots.
    camera.position.set(DEFAULT_CAMERA_POS.x,DEFAULT_CAMERA_POS.y,DEFAULT_CAMERA_POS.z)
    const el=gl.domElement, c=new OrbitControls(camera,el)
    const t=DEFAULT_CAMERA_TARGET; c.target.set(t.x,t.y,t.z)
    c.minPolarAngle=0.25; c.maxPolarAngle=Math.PI/2.25
    c.minDistance=7; c.maxDistance=28
    c.enableDamping=true; c.dampingFactor=0.11
    c.enablePan=true; c.screenSpacePanning=false; c.panSpeed=0.95
    bindButtons(c,mode.current)
    const clamp=()=>keepInBounds(c)
    c.addEventListener('change',clamp); c.update()
    control.current=c
    let held:{last:PointerEvent;panning:boolean}|null=null
    const down=(e:PointerEvent)=>{
      if(!e.isPrimary)return
      const pan=mode.current || e.ctrlKey
      editBlocked.current=pan || e.button!==0
      if(editBlocked.current)cancelEdits()
      const panning=e.button===0?pan:e.button===2&&!pan
      if(panning)el.dataset.panning='true'
      held={last:e,panning}
      // Three inverts BOTH configured mouse actions for Ctrl/Meta/Shift inside its
      // own pointerdown. Compensate for this event only, without changing the event.
      bindButtons(c,(e.ctrlKey || e.metaKey || e.shiftKey)?!pan:pan)
    }
    const restore=()=>bindButtons(c,mode.current)
    const moving=(e:PointerEvent)=>{if(held?.last.pointerId===e.pointerId)held.last=e}
    const end=(e:PointerEvent)=>{
      if(held?.last.pointerId===e.pointerId){held=null;delete el.dataset.panning}
      // Keep the edit guard through click, even if Ctrl is released before pointerup.
    }
    const handOver=(ctrl:boolean)=>{
      if(!held || held.panning || !(held.last.buttons&1) || held.last.pointerType!=='mouse')return
      const e=held.last
      editBlocked.current=true; cancelEdits()
      // Changing mouseButtons cannot change the action already latched at pointerdown.
      // End that single OrbitControls gesture and start its pan at the current pixel.
      // Non-bubbling local events do not invent canvas clicks or arm R3F's parent.
      const init={pointerId:e.pointerId,pointerType:e.pointerType,isPrimary:true,
        clientX:e.clientX,clientY:e.clientY,button:0,buttons:1,ctrlKey:ctrl||e.ctrlKey}
      el.dispatchEvent(new PointerEvent('pointercancel',init))
      el.dispatchEvent(new PointerEvent('pointerdown',init))
    }
    const key=(e:KeyboardEvent)=>{if(e.key==='Control'&&!e.repeat)handOver(true)}
    const blur=()=>{
      editBlocked.current=true
      if(held){
        const e=held.last
        if(el.hasPointerCapture(e.pointerId))el.dispatchEvent(new PointerEvent('pointercancel',{
          pointerId:e.pointerId,pointerType:e.pointerType,isPrimary:true}))
      }
      held=null;delete el.dataset.panning
    }
    handoff.current=handOver
    el.addEventListener('pointerdown',down,true)
    el.addEventListener('pointerdown',restore)
    window.addEventListener('pointermove',moving,true)
    window.addEventListener('pointerup',end,true)
    window.addEventListener('pointercancel',end,true)
    window.addEventListener('keydown',key,true);window.addEventListener('blur',blur)
    return ()=>{
      blur(); handoff.current=null
      el.removeEventListener('pointerdown',down,true);el.removeEventListener('pointerdown',restore)
      window.removeEventListener('pointermove',moving,true)
      window.removeEventListener('pointerup',end,true);window.removeEventListener('pointercancel',end,true)
      window.removeEventListener('keydown',key,true);window.removeEventListener('blur',blur)
      c.removeEventListener('change',clamp);c.dispose();control.current=null
    }
  },[camera,gl,control,resetViewSignal,editBlocked,cancelEdits])
  useEffect(()=>{
    if(!(camera instanceof PerspectiveCamera) || !size.width || !size.height)return
    const fit=2*Math.atan(10.8/(19*size.width/size.height))*180/Math.PI
    camera.fov=Math.max(42,Math.min(100,fit))
    camera.updateProjectionMatrix()
  },[camera,size.width,size.height])
  useFrame(()=>{const c=control.current;if(c?.enabled){c.update();keepInBounds(c)}},-1)
  return null
}

type Point = {x:number;z:number}
type Entity = NonNullable<Selection>
type Grip = Entity & {pointerId:number; downX:number; downY:number; offset:Point; moved:boolean}
const floor = new Plane(new Vector3(0,1,0),-0.02)

function Reticle({point,tool}:{point:Point;tool:'fire'|'person'}) {
  const room=roomIdFromX(point.x), color=tool==='fire'?'#ffad62':'#7bdcff'
  const label=useMemo(()=>{
    const c=document.createElement('canvas');c.width=192;c.height=64
    const ctx=c.getContext('2d')
    if(ctx){
      ctx.fillStyle='#132633';ctx.fillRect(0,0,192,64)
      ctx.font='bold 39px system-ui';ctx.textAlign='center';ctx.textBaseline='middle'
      ctx.fillStyle=color;ctx.fillText(room,96,33)
    }
    const t=new CanvasTexture(c);t.colorSpace=SRGBColorSpace;return t
  },[room,color])
  useEffect(()=>()=>label.dispose(),[label])
  return <group position={[point.x,0.07,point.z]}>
    <mesh rotation={[-Math.PI/2,0,0]} renderOrder={5}><ringGeometry args={[0.37,0.44,48]}/>
      <meshBasicMaterial color={color} depthWrite={false} depthTest={false} toneMapped={false}/></mesh>
    <sprite position={[0,0.56,0]} scale={[0.88,0.30,1]} renderOrder={6}>
      <spriteMaterial map={label} depthWrite={false} depthTest={false} toneMapped={false}/>
    </sprite>
  </group>
}

function InteractiveFloor(props:Props) {
  const {snapshot,connected,onPressButton,onToggleWire,tool,selection,personIdleRoam,panActive}=props
  const {gl,camera}=useThree()
  const control=useRef<OrbitControls|null>(null), grip=useRef<Grip|null>(null)
  const floorDown=useRef<ToolMode|null>(null), editBlocked=useRef(false)
  const current=useRef(props)
  const [preview,setPreview]=useState<DragPreview>(null), [hover,setHover]=useState<Point|null>(null)
  const ray=useMemo(()=>new Raycaster(),[]), ndc=useMemo(()=>new Vector2(),[])
  const hit=useMemo(()=>new Vector3(),[])
  useLayoutEffect(()=>{current.current=props},[props])
  const worldPoint=useCallback((e:PointerEvent)=>{
    const rect=gl.domElement.getBoundingClientRect()
    if(!rect.width || !rect.height)return null
    ndc.set((e.clientX-rect.left)/rect.width*2-1,1-(e.clientY-rect.top)/rect.height*2)
    ray.setFromCamera(ndc,camera)
    return ray.ray.intersectPlane(floor,hit)?{x:hit.x,z:hit.z}:null
  },[camera,gl,hit,ndc,ray])
  const clearGrip=useCallback(()=>{
    grip.current=null
    if(control.current)control.current.enabled=true
    setPreview(null)
  },[])
  const cancel=useCallback(()=>{
    floorDown.current=null
    setHover(null)
    if(grip.current)clearGrip()
  },[clearGrip])
  const move=useCallback((e:PointerEvent,release=false)=>{
    const g=grip.current
    if(!g || e.pointerId!==g.pointerId)return
    const p=current.current
    const present=!editBlocked.current && !e.ctrlKey && !p.panActive && p.connected && p.tool==='select' && (g.kind==='fire'?
      p.snapshot?.physics.fires.some(f=>f.id===g.id):p.snapshot?.physics.people.some(h=>h.id===g.id && h.visible))
    if(!present){cancel();return}
    // A click must never reset a person's home or evacuation state.
    g.moved ||= Math.hypot(e.clientX-g.downX,e.clientY-g.downY)>4
    const at=worldPoint(e)
    const dest=at && clampFloorPoint(at.x+g.offset.x,at.z+g.offset.z)
    if(release){
      // Disarm first: both the floor and the window can see the same release.
      clearGrip()
      if(g.moved && dest)p.onCommitMove(g.kind,g.id,dest.x,dest.z)
    }else if(g.moved && dest){
      setPreview({kind:g.kind,id:g.id,...dest})
    }
  },[cancel,clearGrip,worldPoint])
  useEffect(()=>{
    const onMove=(e:PointerEvent)=>move(e), up=(e:PointerEvent)=>move(e,true)
    // Orbit or the browser can lose canvas capture while a window drag is still active.
    const pointerCancel=(e:PointerEvent)=>{if(grip.current?.pointerId===e.pointerId)cancel()}
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape')cancel()}
    window.addEventListener('pointermove',onMove);window.addEventListener('pointerup',up)
    window.addEventListener('pointercancel',pointerCancel)
    window.addEventListener('blur',cancel);window.addEventListener('keydown',key)
    return ()=>{
      window.removeEventListener('pointermove',onMove);window.removeEventListener('pointerup',up)
      window.removeEventListener('pointercancel',pointerCancel)
      window.removeEventListener('blur',cancel);window.removeEventListener('keydown',key)
      grip.current=null
      if(control.current)control.current.enabled=true
    }
  },[move,cancel])
  useLayoutEffect(()=>{cancel()},[tool,connected,panActive,props.resetViewSignal,cancel])
  useLayoutEffect(()=>{
    const g=grip.current
    if(g && !(g.kind==='fire'?snapshot?.physics.fires.some(f=>f.id===g.id):
      snapshot?.physics.people.some(h=>h.id===g.id && h.visible)))cancel()
  },[snapshot,cancel])
  function start(entity:Entity,e:ThreeEvent<PointerEvent>,anchor:Point){
    if(panActive || editBlocked.current || e.ctrlKey || tool!=='select' || !connected || !snapshot || !e.isPrimary || e.button!==0)return
    e.stopPropagation()
    if(grip.current)return
    floorDown.current=null
    const at=worldPoint(e.nativeEvent)
    if(!at)return
    props.onSelect(entity)
    grip.current={...entity,pointerId:e.pointerId,downX:e.clientX,downY:e.clientY,
      offset:{x:anchor.x-at.x,z:anchor.z-at.z},moved:false}
    if(control.current)control.current.enabled=false
    setPreview({...entity,x:anchor.x,z:anchor.z})
  }
  const picked=(kind:Entity['kind'],id:string)=>selection?.kind===kind && selection.id===id
  const localPreview=(kind:Entity['kind'],id:string)=>preview?.kind===kind && preview.id===id ? preview : null
  const rooms = snapshot?.physics.rooms ?? []
  const stations = snapshot?.stations ?? []
  const live = connected && snapshot !== null
  const motion = live && !snapshot.paused
  const nowMs = snapshot?.nowMs
  const phase = nowMs == null ? 'N/A' : (() => {
    const hour = new Date(nowMs + 7 * 3600000).getUTCHours()
    return hour >= 22 || hour < 6 ? 'NIGHT' : 'DAY'
  })()
  const speed = snapshot?.speed ?? 1
  return <>
    <CameraRig control={control} panActive={panActive} resetViewSignal={props.resetViewSignal}
      editBlocked={editBlocked} cancelEdits={cancel}/>
    <RoomsArchitecture rooms={rooms} evacuating={live && stations.some(s=>s.oracle?.evac===true)} motion={motion}/>
    <mesh name="interactive room floor" position={[0,0.02,0]} rotation={[-Math.PI/2,0,0]}
      onPointerMove={e=>{
        if(live && !panActive && !e.ctrlKey && (!e.buttons || !editBlocked.current) && !grip.current && (tool==='fire'||tool==='person'))setHover(clampFloorPoint(e.point.x,e.point.z))
      }}
      onPointerOut={()=>setHover(null)}
      onPointerDown={e=>{if(!panActive && !e.ctrlKey && !editBlocked.current && e.isPrimary && e.button===0 && !grip.current)floorDown.current=live?tool:null}}
      onPointerUp={e=>move(e.nativeEvent,true)}
      onClick={e=>{
        const armed=floorDown.current;floorDown.current=null
        if(panActive || e.ctrlKey || editBlocked.current || !live || armed!==tool || e.button!==0 || e.delta>4 || grip.current)return
        const {x,z}=clampFloorPoint(e.point.x,e.point.z)
        if(tool==='fire')props.onPlaceFire(x,z)
        else if(tool==='person')props.onPlacePerson(x,z)
        else if(tool==='select')props.onSelect(null)
      }}>
      <planeGeometry args={[18,6]}/><meshBasicMaterial transparent opacity={0} depthWrite={false} colorWrite={false}/>
    </mesh>
    {live && !panActive && hover && (tool==='fire'||tool==='person') && <Reticle point={hover} tool={tool}/>}
    {rooms.map(room=><Esp32Unit key={room.deviceId} room={room}
      station={live?stations.find(s=>s.deviceId===room.deviceId):undefined}
      phase={live?phase:'N/A'} motion={motion} speed={speed} tool={panActive?'pan':tool} isDragging={preview!==null || panActive}
      onPressButton={id=>{if(!editBlocked.current && !panActive)onPressButton(id)}}
      onToggleWire={(id,sensor,cut)=>{if(!editBlocked.current && !panActive)onToggleWire(id,sensor,cut)}}/>)}
    {live && snapshot.physics.fires.map(fire=><FireEntity key={fire.id} fire={fire} motion={motion} speed={speed}
      selected={picked('fire',fire.id)} previewPos={localPreview('fire',fire.id)}
      onStartDrag={!panActive && tool==='select'?(e,p)=>start({kind:'fire',id:fire.id},e,p):undefined}/>)}
    {live && snapshot.physics.people.filter(h=>h.visible).map(person=><PersonEntity key={person.id} person={person}
      motion={motion} speed={speed} idleRoam={personIdleRoam} roomX={rooms.find(r=>r.roomId===person.roomId)?.x ?? person.x}
      selected={picked('person',person.id)} previewPos={localPreview('person',person.id)}
      onStartDrag={!panActive && tool==='select'?(e,p)=>start({kind:'person',id:person.id},e,p):undefined}/>)}
  </>
}

export function Scene3D(props:Props) {
  const {snapshot,animateSky,celestialEnabled}=props
  const [reducedMotion,setReducedMotion]=useState(()=>window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(()=>{
    const media=window.matchMedia('(prefers-reduced-motion: reduce)')
    const changed=()=>setReducedMotion(media.matches)
    changed();media.addEventListener('change',changed)
    return ()=>media.removeEventListener('change',changed)
  },[])
  return <GraphicsBoundary><Canvas shadows dpr={[1, 1.5]}
    style={{ width: '100%', height: '100%', touchAction: 'none' }}
    gl={{ antialias: true, alpha: false, powerPreference: 'low-power' }}
    camera={{ position: [0, 14.5, 13.5], fov: 42, near: 0.15, far: 90 }}
    fallback={<Unavailable />} aria-label="Mô hình tầng F03: ba phòng, hành lang và ba trạm ESP32">
    {celestialEnabled?<CelestialSky nowMs={snapshot?.nowMs ?? null} animateSky={animateSky && !reducedMotion}/>:<NeutralLighting/>}
    <InteractiveFloor {...props}/>
  </Canvas></GraphicsBoundary>
}
