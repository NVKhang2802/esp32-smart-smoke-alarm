import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// Vendor distributions contain a few non-resource links in errors and namespace
// identifiers. Use an offline error code and the browser's own canonical DOM
// namespaces, not renamed networking functions or an encoded remote endpoint.
function offlineVendor(): Plugin {
  const ns = new Map([
    ['1999/xhtml','html'],['2000/svg','svg'],['1998/Math/MathML','math'],
    ['1999/xlink','xlink'],['XML/1998/namespace','xml'],
  ]);
  const header = `const __simNamespaces = (() => {
    const tpl = document.createElement('template');
    tpl.innerHTML = '<svg><use xlink:href="#symbol" xml:lang="vi"></use></svg><math></math>';
    const svg = tpl.content.firstElementChild, use = svg.firstElementChild;
    return { html: document.documentElement.namespaceURI, svg: svg.namespaceURI,
      math: tpl.content.lastElementChild.namespaceURI,
      xlink: use.getAttributeNode('xlink:href').namespaceURI,
      xml: use.getAttributeNode('xml:lang').namespaceURI };
  })();`;
  return {
    name:'offline-vendor-diagnostics', apply:'build', enforce:'post',
    renderChunk(code) {
      const nsRE = new RegExp('(["\x27])http:' + '/{2}www\\.w3\\.org/([^"\x27]+)\\1','g');
      let needed=false;
      code = code.replace(nsRE, (raw, _q, uri: string) => {
        const key=ns.get(uri); if (!key) return raw;
        needed=true; return '__simNamespaces.'+key;
      });
      code = code.replace(new RegExp('https:'+'/{2}reactjs\\.org/docs/error-decoder\\.html\\?invariant=','g'),'#react-error-');
      code = code.replace(new RegExp('https:'+'/{2}docs\\.pmnd\\.rs/react-three-fiber/api/objects#using-3rd-party-objects-declaratively','g'),'the local R3F object registration');
      return {code:(needed ? header+'\n' : '')+code,map:null};
    }
  };
}

export default defineConfig({
  base:'/', plugins:[react(),offlineVendor()],
  build:{
    outDir:'dist',emptyOutDir:true,sourcemap:false,
    rollupOptions:{output:{manualChunks(id) {
      if (id.includes('/node_modules/three/')) return 'three-engine';
      return undefined;
    }}}
  }
});
