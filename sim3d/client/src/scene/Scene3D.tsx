import { Component, type ReactNode, useEffect, useRef } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { PerspectiveCamera } from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { SimSnapshot } from '../types/sim'
import { RoomsArchitecture } from './RoomsArchitecture'
import { Esp32Unit } from './Esp32Unit'
import { FireEntity } from './FireEntity'
import { PersonEntity } from './PersonEntity'

type Props = {
  snapshot: SimSnapshot | null
  connected: boolean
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

function CameraRig() {
  const { camera, gl, size } = useThree()
  const control = useRef<OrbitControls | null>(null)
  useEffect(() => {
    const c = new OrbitControls(camera, gl.domElement)
    c.target.set(0, 0.5, 0.5)
    c.minPolarAngle = 0.25
    c.maxPolarAngle = Math.PI / 2.25
    c.minDistance = 7
    c.maxDistance = 28
    c.enableDamping = true
    c.dampingFactor = 0.11
    c.enablePan = false
    c.update()
    control.current = c
    return () => { c.dispose(); control.current = null }
  }, [camera, gl])
  useEffect(() => {
    if (!(camera instanceof PerspectiveCamera) || !size.width || !size.height) return
    // Frame all three rooms on narrow panels without resetting the user's orbit.
    const fit = 2 * Math.atan(10.8 / (19 * size.width / size.height)) * 180 / Math.PI
    camera.fov = Math.max(42, Math.min(100, fit))
    camera.updateProjectionMatrix()
  }, [camera, size.width, size.height])
  useFrame(() => { control.current?.update() }, -1)
  return null
}

export function Scene3D({ snapshot, connected, onPressButton }: Props) {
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
  return <GraphicsBoundary><Canvas shadows dpr={[1, 1.5]}
    style={{ width: '100%', height: '100%', touchAction: 'none' }}
    gl={{ antialias: true, alpha: false, powerPreference: 'low-power' }}
    camera={{ position: [0, 14.5, 13.5], fov: 42, near: 0.15, far: 90 }}
    fallback={<Unavailable />} aria-label="Mô hình tầng F03: ba phòng, hành lang và ba trạm ESP32">
    <color attach="background" args={['#162430']} />
    <fog attach="fog" args={['#162430', 33, 65]} />
    <ambientLight intensity={0.72} />
    <hemisphereLight args={['#e4f5ff', '#526272', 1.5]} />
    <directionalLight castShadow position={[-7, 14, 8]} intensity={2.2} color="#fff4d9"
      shadow-mapSize-width={1024} shadow-mapSize-height={1024} shadow-bias={-0.0006}
      shadow-camera-left={-14} shadow-camera-right={14} shadow-camera-top={11} shadow-camera-bottom={-11} />
    <CameraRig />
    <RoomsArchitecture rooms={rooms} evacuating={live && stations.some(s => s.oracle?.evac === true)} motion={motion} />
    {rooms.map(room => <Esp32Unit key={room.deviceId} room={room}
      station={live ? stations.find(s => s.deviceId === room.deviceId) : undefined}
      phase={live ? phase : 'N/A'} motion={motion} speed={speed} onPressButton={onPressButton} />)}
    {live && snapshot.physics.fires.map((fire) => <FireEntity key={fire.id} fire={fire}
      motion={motion} speed={speed} />)}
    {live && snapshot.physics.people.filter(person => person.visible === true).map(person =>
      <PersonEntity key={person.id} person={person} motion={motion} speed={speed} />)}
  </Canvas></GraphicsBoundary>
}
