import * as THREE from 'three';

// Placeholder bootstrap — replaced by the real game during the build phases.
const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1018);
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 1000);
camera.position.set(3, 2, 5);
camera.lookAt(0, 0, 0);

scene.add(new THREE.HemisphereLight(0x88aaff, 0x223344, 2.0));
const key = new THREE.DirectionalLight(0xffffff, 3.0);
key.position.set(5, 8, 4);
scene.add(key);

const mesh = new THREE.Mesh(
  new THREE.TorusKnotGeometry(1, 0.32, 220, 32),
  new THREE.MeshStandardMaterial({ color: 0xd21f26, metalness: 0.9, roughness: 0.22 })
);
scene.add(mesh);

renderer.setAnimationLoop((t) => {
  mesh.rotation.set(t * 0.0003, t * 0.0005, 0);
  renderer.render(scene, camera);
});

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// Capture contract used by tools/shot.mjs
window.__APEX__ = {
  ready: true,
  version: 'bootstrap',
  pause() { renderer.setAnimationLoop(null); },
  renderFrame(i) { mesh.rotation.set(i * 0.01, i * 0.017, 0); renderer.render(scene, camera); },
};
