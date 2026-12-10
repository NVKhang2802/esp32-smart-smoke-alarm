import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import { CanvasTexture, Color, InstancedMesh, MeshBasicMaterial, Object3D, SRGBColorSpace } from 'three'
import type { SimPhysicsRoom } from '../types/sim'

type Block = [number, number, number, number, number, number, string, number?]
const edge = '#253d49', wall = '#74949c', steel = '#537480'
const palettes = ['#28b9ad', '#dfae62', '#719dcc']

function buildShell(rooms: readonly SimPhysicsRoom[]): Block[] {
  const out: Block[] = []
  const b = (...args: Block) => { out.push(args) }
  b(0, -0.47, 0.9, 26, 0.12, 14.4, '#20323f')
  b(0, -0.23, 1.15, 19.45, 0.35, 8.96, '#304854')
  b(0, -0.025, 4.25, 19, 0.08, 2.5, '#54717a')
  // Inlaid centreline and print registration marks on the common corridor.
  for (let n = -18; n <= 18; n++) {
    b(n / 2, 0.024, 5.28, 0.025, 0.011, n % 2 ? 0.10 : 0.22, '#b5caca')
    if (n % 2 === 0 && Math.abs(n) > 4) b(n / 2, 0.026, 4.27, 0.52, 0.013, 0.025, '#83a4a7')
  }
  for (const x of [-9, -3, 3, 9]) {
    b(x, 1.4, 0, 0.12, 2.8, 6.0, wall)
    b(x, 2.82, 0, 0.16, 0.045, 6.06, steel)
  }
  rooms.forEach((r, idx) => {
    const x = r.x, z = r.z, accent = palettes[idx % palettes.length]
    b(x, -0.04, z, 5.96, 0.12, 6, '#789197')
    b(x, 1.4, z - 3, 5.94, 2.8, 0.14, '#91aab0')
    b(x, 2.81, z - 3, 5.98, 0.07, 0.18, steel)
    b(x, 0.33, z - 2.90, 5.84, 0.34, 0.055, wall)
    b(x, 1.90, z - 2.90, 5.82, 0.055, 0.045, accent)
    for (let k = -2; k <= 2; k++) {
      b(x + k, 0.026, z, 0.016, 0.008, 5.96, '#607e87')
      b(x, 0.027, z + k, 5.94, 0.008, 0.016, '#607e87')
    }
    const dx = r.doorX, dz = r.doorZ
    // 1.4 m aperture; two low cutaway front panels and an outward-opening leaf.
    for (const side of [-1, 1]) {
      b(dx + side * 1.85, 0.24, dz, 2.30, 0.48, 0.10, '#8ca4a8')
      b(dx + side * 1.85, 0.50, dz, 2.30, 0.042, 0.13, accent)
      b(dx + side * 0.75, 1.06, dz, 0.10, 2.12, 0.14, edge)
    }
    b(dx, 2.12, dz, 1.59, 0.095, 0.15, edge)
    b(dx, 2.28, dz, 0.79, 0.22, 0.13, '#288964')
    const angle = -1.26, leaf = 1.32
    b(dx - 0.68 + Math.cos(angle) * leaf / 2, 0.65, dz - Math.sin(angle) * leaf / 2,
      leaf, 1.28, 0.065, '#668a91', angle)
    b(dx, 0.036, dz + 0.10, 1.39, 0.016, 0.32, '#aec9b7')
    const table = (tx: number, tz: number, w: number, d: number, surface: string) => {
      b(tx, 0.78, tz, w, 0.11, d, surface)
      for (const a of [-1, 1]) for (const s of [-1, 1])
        b(tx + a * (w / 2 - 0.09), 0.37, tz + s * (d / 2 - 0.09), 0.085, 0.74, 0.085, edge)
    }
    const chair = (cx: number, cz: number) => {
      b(cx, 0.23, cz, 0.19, 0.41, 0.2, edge)
      b(cx, 0.46, cz, 0.47, 0.10, 0.52, '#385765')
      b(cx, 0.70, cz + 0.22, 0.47, 0.41, 0.09, '#4d707b')
    }
    if (r.roomId === 'P302') {
      table(x - 1.72, -0.52, 1.85, 1.03, '#c1caba')
      chair(x - 1.68, 0.43)
      b(x - 1.68, 1.02, -0.79, 0.11, 0.32, 0.12, edge)
      b(x - 1.68, 1.23, -0.78, 0.88, 0.46, 0.09, '#233945')
      b(x - 1.68, 1.23, -0.724, 0.78, 0.37, 0.018, '#4ea6a0')
      b(x - 1.68, 0.85, -0.24, 0.65, 0.025, 0.22, '#486275')
      b(x + 2.2, 0.46, -1.94, 0.75, 0.88, 0.8, '#587780')
      for (let i = 0; i < 3; i++) b(x+2.2, 0.27+i*0.23, -1.533, 0.59, 0.025, 0.02, '#c4c8a8')
    } else if (r.roomId === 'P303') {
      for (const sx of [-1, 1]) {
        const px = x + sx * 1.84
        for (const side of [-1, 1]) for (const end of [-1, 1])
          b(px + side * 0.49, 1.08, -0.62 + end * 1.12, 0.065, 2.10, 0.065, edge)
        for (let i = 0; i < 3; i++) {
          const h = 0.2 + i * 0.77
          b(px,h,-0.62,1.04,0.065,2.35,steel)
          for (let k=0;k<2;k++) {
            const pz = -1.19 + k * 0.97
            b(px,h+0.27,pz,0.72,0.48,0.69, k ? '#c2a377' : '#89a6a8')
            b(px,h+0.29,pz+0.35,0.34,0.13,0.016,k ? '#f0bf5e' : '#458f84')
          }
        }
      }
    } else if (r.roomId === 'P304') {
      b(x-1.88,0.53,-0.73,1.02,1.00,2.45,'#577483')
      b(x-1.88,1.05,-0.73,1.12,0.09,2.55,'#c1cbca')
      b(x-1.88,1.11,-1.22,0.79,0.04,0.89,edge)
      for(const i of [-1,1]) for(const k of [-1,1])
        b(x-1.88+i*0.18,1.14,-1.22+k*0.20,0.20,0.018,0.20,'#879ba3')
      table(x + 1.75,-0.39,1.28,1.05,'#b9a78d')
      chair(x + 1.71, 0.54)
    }
  })
  return out
}

function BlockBatch({ blocks }: { blocks: Block[] }) {
  const mesh = useRef<InstancedMesh>(null)
  useLayoutEffect(() => {
    const m = mesh.current
    if (!m) return
    const dummy = new Object3D(), color = new Color()
    blocks.forEach(([x,y,z,w,h,d,c,angle], i) => {
      dummy.position.set(x,y,z); dummy.scale.set(w,h,d); dummy.rotation.y = angle ?? 0
      dummy.updateMatrix(); m.setMatrixAt(i, dummy.matrix); m.setColorAt(i, color.set(c))
    })
    m.instanceMatrix.needsUpdate = true
    if (m.instanceColor) m.instanceColor.needsUpdate = true
    m.computeBoundingSphere()
  }, [blocks])
  return <instancedMesh key={blocks.length} ref={mesh} args={[undefined, undefined, blocks.length]} castShadow receiveShadow>
    <boxGeometry /><meshStandardMaterial roughness={0.84} metalness={0.12} />
  </instancedMesh>
}

function Printing({ text, pos, floor = false, width = 1.2, color = '#d1e8df' }: {
  text: string; pos: [number,number,number]; floor?: boolean; width?: number; color?: string
}) {
  const texture = useMemo(() => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 90
    const ctx = c.getContext('2d')
    if (ctx) {
      ctx.font='600 54px system-ui'; ctx.textAlign='center'; ctx.textBaseline='middle'
      ctx.fillStyle=color; ctx.fillText(text,c.width/2,c.height/2,c.width-12)
    }
    const t = new CanvasTexture(c); t.colorSpace = SRGBColorSpace; return t
  }, [text,color])
  useEffect(() => () => texture.dispose(), [texture])
  return <mesh position={pos} rotation={floor ? [-Math.PI/2,0,0] : [0,0,0]}>
    <planeGeometry args={[width, width*90/640]} />
    <meshBasicMaterial map={texture} transparent depthWrite={false} toneMapped={false} />
  </mesh>
}
function CorridorSignal({ on, motion }: { on: boolean; motion: boolean }) {
  const mat = useMemo(() => new MeshBasicMaterial({transparent: true, toneMapped:false}), [])
  useLayoutEffect(() => { mat.color.set(on?'#ff493e':'#9bb9bb') }, [mat,on])
  useEffect(() => () => mat.dispose(), [mat])
  useFrame(({clock}) => {
    mat.opacity = on ? (motion ? 0.68+0.32*Math.cos(clock.elapsedTime*5.2) : 1) : 0.22
  })
  return <group>{[-6,0,6].map(x => <group key={x}>
    <mesh position={[x,0.08,5.43]} material={mat}><boxGeometry args={[2.2,0.045,0.07]} /></mesh>
    <mesh position={[x+0.56,2.24,3.02]} material={mat}><sphereGeometry args={[0.08,8,6]} /></mesh>
  </group>)}</group>
}
const Shell = memo(function Shell({ rooms }: { rooms: readonly SimPhysicsRoom[] }) {
  const blocks = useMemo(() => buildShell(rooms),[rooms])
  return <group><BlockBatch blocks={blocks}/>
    <Printing text="Z O N E   F 0 3" pos={[0,0.044,4.49]} floor width={3.3} />
    {rooms.map((r,i) => <group key={r.roomId}>
      <Printing text="EXIT  ↑" pos={[r.doorX,2.28,r.doorZ+0.072]} width={0.70} />
      <Printing text={r.name.toLocaleUpperCase('vi')} pos={[r.x,0.040,1.50]} floor width={3.35}
        color={['#203e40','#423a2f','#263c50'][i%3]} />
    </group>)}</group>
}, (a,b) => a.rooms.length===b.rooms.length && a.rooms.every((r,i)=>{
  const s=b.rooms[i]
  return r.roomId===s.roomId && r.x===s.x && r.z===s.z && r.doorX===s.doorX && r.doorZ===s.doorZ && r.name===s.name
}))
export function RoomsArchitecture({rooms,evacuating,motion}:{
  rooms: readonly SimPhysicsRoom[]; evacuating:boolean; motion:boolean
}) {
  return <><Shell rooms={rooms}/><CorridorSignal on={evacuating} motion={motion}/></>
}
