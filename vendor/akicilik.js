// Çelik Hat — akıcılık yardımcıları (oyun.js içinden çağrılır).
//
// 1) EsyaAlani: "esya" modelleri (kerpiç ev, telgraf direği, saman…) eskiden tek dev
//    ağda birleşiyordu; bir köy her karede milyonlarca üçgen çiziyordu. Burada her model
//    örneklenir (InstancedMesh), 64 m'lik hücrelerde ayıklanır ve uzaklığa göre üç
//    ayrıntı düzeyinden biriyle çizilir (assets/props/esya/lod.glb).
// 2) isit(): shader'ları, dokuları ve ağları yükleme ekranındayken hazırlar.
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const HUCRE = 64;
const _kam = new THREE.Vector3();
const _merkez = new THREE.Vector3();

// Yakın ışık döngüsü: etkisi olmayan ışığın pahalı kısmını atla.
THREE.ShaderChunk.lights_fragment_begin = THREE.ShaderChunk.lights_fragment_begin.replace(
  /(for \( int i = 0; i < NUM_POINT_LIGHTS; i \+\+ \) \{[\s\S]*?)(RE_Direct\( directLight,[^;]*;)/,
  "$1if ( directLight.visible ) { $2 }",
);

/** lod.glb'yi indirir, düzeyleri modellere bağlar. İnmezse tam ayrıntı kullanılır. */
export async function esyaLod(yukleyici, yol, modeller) {
  await Promise.all([
    esyaDuzeyleri(yukleyici, yol, modeller),
    torbaYukle(yukleyici, yol.replace("esya/lod.glb", "torba/torba.glb")),
  ]);
}

async function esyaDuzeyleri(yukleyici, yol, modeller) {
  try {
    const { scene } = await yukleyici.loadAsync(yol);
    scene.updateMatrixWorld(true);
    scene.traverse((m) => {
      const e = m.isMesh && /^(.+)@(\d)$/.exec(m.name);
      if (!e) return;
      if (e[1].startsWith("krupp75_")) {
        (ekLod[e[1]] ??= [])[e[2] - 1] = m.geometry;
        return;
      }
      // Yeni kerpiç evin gövdesi ve torbası ayıklanmış sığınak ayrı sadeleştirildi.
      const m0 = modeller.get(e[1].replace(/_(y|t)$/, ""));
      const tur = m0?.duvar ? "_y" : m0?.geo?.userData.torbasiz ? "_t" : "";
      if (!m0?.geo || (/_(y|t)$/.exec(e[1])?.[0] ?? "") !== tur) return;
      const asil = m0.geo;
      const g = m.geometry.clone().applyMatrix4(m.matrixWorld);
      (asil.userData.sade ??= [])[e[2] - 1] = g;
    });
  } catch (e) {
    console.warn("Sade eşya modelleri inmedi, tam ayrıntı kullanılacak", e);
  }
}

/** Birleştirme listesine eklenmek istenen parça eşyaysa kenara ayırır. */
export function esyaTopla(liste, mat, geo, matris) {
  if (!matris || !mat.name?.startsWith("esya_") || matris.determinant() <= 0) return false;
  const e = (liste.esya ??= new Map());
  if (!e.has(mat)) e.set(mat, { geo, matrisler: [] });
  e.get(mat).matrisler.push(matris.clone());
  return true;
}

// Bütün parçaların eşyaları tek havuzda toplanır: haritadaki aynı modeller (torba,
// sandık, ev…) ayrıntı düzeyi başına TEK çizim çağrısıyla çizilir. Görünmeyenler tek tek
// ayıklanır; liste yalnızca kamera yer/yön değiştirince yenilenir.
const alanlar = new Set();
let havuz = new Map(); // "geo|malzeme|gölge" -> InstancedMesh
const _havuzKam = { yer: new THREE.Vector3(Infinity, 0, 0), yon: new THREE.Vector3(), zoom: 0, sahne: null, sayi: -1 };
const _dunya = new THREE.Vector3();

class EsyaAlani extends THREE.Object3D {
  /**
   * @param ogeler [{ m: Matrix4, geolar: [yakın, orta, uzak], renk?: Color }]
   * @param esikler (yarıçap) => [orta düzeye geçiş, uzak düzeye geçiş, menzil]
   */
  constructor(mat, ogeler, golge, esikler) {
    super();
    this.name = "esya-alani";
    this.mat = mat;
    this.golge = golge;
    this.hucreler = [];
    const harita = new Map();
    for (const { m, geolar, renk } of ogeler) {
      if (!geolar[0].boundingSphere) geolar[0].computeBoundingSphere();
      const s = geolar[0].boundingSphere.clone().applyMatrix4(m);
      const { x, y, z } = s.center;
      const k = Math.floor(x / HUCRE) + "," + Math.floor(z / HUCRE);
      if (!harita.has(k)) harita.set(k, []);
      harita.get(k).push({ m, geolar, renk, x, y, z, r: s.radius, d: -1, esik: esikler(s.radius) });
    }
    for (const uyeler of harita.values()) {
      const kure = new THREE.Sphere();
      kure.makeEmpty();
      for (const u of uyeler) kure.union(new THREE.Sphere(_merkez.set(u.x, u.y, u.z), u.r));
      this.hucreler.push({ uyeler, kure });
    }
    alanlar.add(this);
  }

  /** Yerel konumları bir kez dünyaya çevir (parçalar yerinden oynamaz). */
  dunyaya() {
    this._hazir = true;
    this.updateWorldMatrix(true, false);
    for (const { uyeler, kure } of this.hucreler) {
      kure.applyMatrix4(this.matrixWorld);
      for (const u of uyeler) {
        _merkez.set(u.x, u.y, u.z).applyMatrix4(this.matrixWorld);
        u.dx = _merkez.x;
        u.dy = _merkez.y;
        u.dz = _merkez.z;
        u.dm = new Float32Array(new THREE.Matrix4().multiplyMatrices(this.matrixWorld, u.m).elements);
      }
    }
  }
}

function havuzAgi(sahne, geo, alan, renkli) {
  const k = `${geo.uuid}|${alan.mat.uuid}|${alan.golge}`;
  let ag = havuz.get(k);
  if (!ag) havuz.set(k, (ag = agKur(sahne, geo, alan.mat, alan.golge, renkli, 32)));
  else if (ag._n >= ag.instanceMatrix.count) {
    // Kapasite doldu: iki katı büyüklükte yenisine geç.
    const yeni = agKur(sahne, geo, alan.mat, alan.golge, renkli, ag.instanceMatrix.count * 2);
    yeni.instanceMatrix.array.set(ag.instanceMatrix.array);
    if (renkli) yeni.instanceColor.array.set(ag.instanceColor.array);
    yeni._n = ag._n;
    ag.removeFromParent();
    ag.dispose();
    havuz.set(k, (ag = yeni));
  }
  return ag;
}

function agKur(sahne, geo, mat, golge, renkli, kapasite) {
  const ag = new THREE.InstancedMesh(geo, mat, kapasite);
  ag.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  if (renkli) {
    ag.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(kapasite * 3), 3);
    ag.instanceColor.setUsage(THREE.DynamicDrawUsage);
  }
  ag.name = "esya-havuz";
  ag.frustumCulled = false; // ayıklama tek tek yapılıyor
  ag.castShadow = golge;
  ag.receiveShadow = true;
  ag.matrixAutoUpdate = false;
  ag.raycast = () => {};
  ag.count = ag._n = 0;
  ag.visible = false;
  sahne.add(ag);
  return ag;
}

function havuzGuncelle(oyun) {
  const h = _havuzKam;
  const kam = _kam.setFromMatrixPosition(oyun.camera.matrixWorld);
  if (h.sahne !== oyun.scene) {
    for (const ag of havuz.values()) {
      ag.removeFromParent();
      ag.dispose();
    }
    havuz = new Map();
    h.sahne = oyun.scene;
    h.sayi = -1;
  }
  let sayi = 0;
  for (const a of alanlar) {
    a._gorunur = gorunurMu(a, oyun.scene);
    if (a._gorunur) {
      if (!a._hazir) {
        a.dunyaya();
        h.sayi = -1;
      }
      sayi++;
    } else if (a._hazir) {
      let k = a;
      while (k.parent) k = k.parent;
      if (k !== oyun.scene) alanlar.delete(a); // parça söküldü
    }
  }
  if (
    sayi === h.sayi &&
    h.yer.distanceToSquared(kam) < 0.25 &&
    h.yon.dot(_yon) > 0.9993 && // ~2°
    Math.abs(bakis.zoom - h.zoom) < 0.02 * h.zoom
  )
    return;
  h.sayi = sayi;
  h.yer.copy(kam);
  h.yon.copy(_yon);
  h.zoom = bakis.zoom;
  for (const ag of havuz.values()) ag._n = 0;
  for (const a of alanlar) {
    if (!a._gorunur) continue;
    for (const { uyeler, kure } of a.hucreler) {
      const hucreUzak = kure.center.distanceTo(kam) - kure.radius;
      if (hucreUzak > 50 && !bakista(kure.center, kure.radius, 0.12)) continue;
      for (const u of uyeler) {
        const gercek = Math.hypot(u.dx - kam.x, u.dy - kam.y, u.dz - kam.z);
        // Ekran dışındaki yalnız gölgesi görüşe düşebilecekse kalır (gölge menzili 46 m).
        // Ama ekranda olmadığı için en sade modeli yeter; dönülünce aynı karede tamı gelir.
        const ekranda = bakista(_dunya.set(u.dx, u.dy, u.dz), u.r, 0.12);
        if (!ekranda && (gercek > 50 + u.r || !bakista(_dunya, u.r * 6, 0.02))) continue;
        // Dürbünle bakınca uzaktaki eşya büyür: uzaklığı yakınlaştırmaya göre say.
        const uzak = gercek * bakis.zoom;
        if (uzak > u.esik[2]) continue;
        const son = u.geolar.length - 1;
        // Sınırda gidip gelmesin diye o anki düzeye %8 pay bırakılır.
        const sinir = (i) => u.esik[i] * (u.d >= 0 && u.d <= i ? 1.08 : 1);
        let d = 0;
        if (son > 0 && uzak > sinir(0)) d = 1;
        if (son > 1 && uzak > sinir(1)) d = 2;
        if (ekranda) u.d = d;
        else d = son;
        const ag = havuzAgi(oyun.scene, u.geolar[d], a, !!u.renk);
        ag.instanceMatrix.array.set(u.dm, ag._n * 16);
        if (u.renk) u.renk.toArray(ag.instanceColor.array, ag._n * 3);
        ag._n++;
      }
    }
  }
  for (const ag of havuz.values()) {
    ag.count = ag._n;
    ag.visible = ag._n > 0;
    if (!ag._n) continue;
    for (const [oz, n] of [[ag.instanceMatrix, 16], [ag.instanceColor, 3]]) {
      if (!oz) continue;
      oz.clearUpdateRanges();
      oz.addUpdateRange(0, ag._n * n);
      oz.needsUpdate = true;
    }
  }
}

const BOLGE = 320;
/**
 * Haritaya yayılmış yapılar malzeme başına tek ağda birleşiyordu; biri görünse
 * hepsi (arkadaki köyler dahil) çiziliyordu. Birleştirme bölge bölge yapılır.
 */
function bolgeyeBol(liste, grup, golge, katilar, katiMats) {
  for (const [mat, geolar] of liste.parts) {
    if (geolar.length < 2) continue;
    const bolgeler = new Map();
    for (const g of geolar) {
      if (!g.boundingSphere) g.computeBoundingSphere();
      const c = g.boundingSphere.center;
      const k = Math.floor(c.x / BOLGE) + "," + Math.floor(c.z / BOLGE);
      (bolgeler.get(k) ?? bolgeler.set(k, []).get(k)).push(g);
    }
    // Çizim çağrısı da pahalıdır: yalnız gerçekten ağır bölgeler ayrılır, kalanı tek ağ.
    const ucgen = (g) => (g.index?.count ?? g.attributes.position.count) / 3;
    const kalan = [];
    for (const [k, parca] of bolgeler) {
      if (parca.reduce((n, g) => n + ucgen(g), 0) >= 5000) continue;
      kalan.push(...parca);
      bolgeler.delete(k);
    }
    if (!bolgeler.size) continue;
    if (kalan.length) bolgeler.set("kalan", kalan);
    if (bolgeler.size < 2) continue;
    const kati = katilar && (!katiMats || katiMats.has(mat) || katiMats.has(mat.userData.solidOf));
    const aglar = [];
    for (const parca of bolgeler.values()) {
      const g = mergeGeometries(parca, false);
      if (!g) break;
      g.computeBoundingSphere();
      const ag = new THREE.Mesh(g, mat);
      ag.castShadow = golge;
      ag.receiveShadow = true;
      aglar.push(ag);
    }
    if (aglar.length !== bolgeler.size) continue; // birleşmeyen varsa eski yol
    for (const ag of aglar) {
      grup.add(ag);
      if (kati) katilar.push(ag);
    }
    for (const g of geolar) g.dispose();
    liste.parts.delete(mat);
  }
}

/** Toplanan eşyaları gruba kurar; mermi çarpışması için sade, görünmez ağ ekler. */
export function esyaKur(liste, grup, golge, katilar, katiMats, hucre) {
  torbaKur(liste, grup, golge);
  if (!hucre) bolgeyeBol(liste, grup, golge, katilar, katiMats);
  if (!liste.esya) return;
  const [k1, k2] = hucre > 0 && matchMedia("(pointer: coarse)").matches ? [4, 12] : [7, 22];
  for (const [mat, { geo, matrisler }] of liste.esya) {
    const geolar = [geo, ...(geo.userData.sade ?? []).filter(Boolean)];
    const alan = new EsyaAlani(mat, matrisler.map((m) => ({ m, geolar })), golge, (r) => [
      Math.max(9, r * k1),
      Math.max(26, r * k2),
      r < 1.5 ? 260 : r < 6 ? 750 : Infinity,
    ]);
    grup.add(alan);
    if (!katilar || (katiMats && !katiMats.has(mat))) continue;
    const sade = geolar.at(-1);
    const gizli = mat.clone();
    gizli.visible = false;
    for (const { uyeler } of alan.hucreler) {
      const g = mergeGeometries(uyeler.map((u) => sade.clone().applyMatrix4(u.m)), false);
      if (!g) continue;
      const kati = new THREE.Mesh(g, gizli);
      grup.add(kati);
      katilar.push(kati);
    }
  }
  liste.esya = null;
}

// ---------------------------------------------------------------- kum torbaları
// Blender'da kumaş simülasyonuyla yapıldı (kum_torbasi.blend): 6 çeşit × 3 ayrıntı.
// uv = doku atlası, uv1 = dokuma örgüsü. Atlas: y_torba_n (normal + örtülme),
// y_torba_m (R dikiş, G kabartı/aşınma, B kumaş tonu).
let torbalar = null;
const _yarim = new THREE.Matrix4().makeRotationY(Math.PI);

async function torbaYukle(yukleyici, yol) {
  try {
    const { scene } = await yukleyici.loadAsync(yol);
    const t = [];
    scene.traverse((o) => {
      const e = o.isMesh && /^torba(\d)@(\d)$/.exec(o.name);
      if (!e) return;
      const k = o.geometry;
      const n = k.attributes.position.count;
      const g = new THREE.BufferGeometry();
      g.setIndex(k.index);
      g.setAttribute("position", k.attributes.position);
      g.setAttribute("normal", k.attributes.normal);
      const atlas = k.attributes.uv;
      const orgu = k.attributes.uv1;
      const yapi = new Float32Array(n * 3);
      const renk = new Float32Array(n * 3).fill(1);
      const uv = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) {
        // glTF'de v aşağı bakar; oyunun dokuları yukarı.
        const ip = atlas.getX(i) < -0.5;
        yapi[i * 3] = ip ? 0.5 : atlas.getX(i);
        yapi[i * 3 + 1] = ip ? 0.5 : 1 - atlas.getY(i);
        yapi[i * 3 + 2] = ip ? 2 : 1;
        uv[i * 2] = orgu.getX(i);
        uv[i * 2 + 1] = 1 - orgu.getY(i);
      }
      g.setAttribute("aYapi", new THREE.BufferAttribute(yapi, 3));
      g.setAttribute("color", new THREE.BufferAttribute(renk, 3));
      g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
      (t[e[1]] ??= [])[e[2]] = g;
    });
    if (t.length) torbalar = t;
  } catch (e) {
    console.warn("Kum torbası modeli inmedi, eskisi kullanılacak", e);
  }
}

/** Torbayı örnekli çizim listesine alır. Model inmediyse false döner. */
export function torbaEkle(liste, mat, matris, h, renk, mobil) {
  if (!torbalar) return false;
  const n = Math.floor(h * 9973);
  const [yakin, orta] = torbalar[n % torbalar.length];
  const uzak = torbalar[0][2];
  const m = matris.clone();
  if ((n / 6) & 1) m.multiply(_yarim);
  (liste.torba ??= { mat, ogeler: [] }).ogeler.push({
    m,
    geolar: mobil ? [orta, uzak] : [yakin, orta, uzak],
    renk: new THREE.Color().setRGB(...renk),
  });
  return true;
}

function torbaKur(liste, grup, golge) {
  if (!liste.torba) return;
  const { mat, ogeler } = liste.torba;
  const esik = ogeler[0].geolar.length > 2 ? [9, 28, Infinity] : [14, Infinity, Infinity];
  grup.add(new EsyaAlani(mat, ogeler, golge, () => esik));
  liste.torba = null;
}

/** Tek tek kurulan torbalar (sabit makineli mevzisi) için [geometri, malzeme]. */
export function torbaTek(detay) {
  const mat = detay.M.cuval.userData.__gfxX?.cuval;
  return torbalar && mat ? [torbalar[0][0], mat] : [detay.G.torba, detay.M.cuval];
}

/** Torba malzemesinin parça gölgelendiricisi: renk. */
export const TORBA_RENK = `
#if YAPI > 0
{
  bool ip = vYa.z > 1.5;
  vec2 ju = vUv0 * (0.4 / 0.3);
  yOy = ip ? vec3(0.5, 0.5, 0.8) : texture2D(yTo, vYa.xy).rgb;
  vec3 yM = ip ? vec3(0.0, 0.5, 0.5) : texture2D(yTm, vYa.xy).rgb;
  yJn = texture2D(yJN, ju).rgb;
  vec3 jr = texture2D(yJ, ju).rgb / uYo;
  float l1 = texture2D(yMk, vYD.xz / 1.9 + vYD.y * 0.21).r;
  float l2 = texture2D(yMk, (vYD.xz + vYD.y * 0.6) / 0.31 + 0.41).g;
  vec3 kuru = vec3(0.345, 0.250, 0.140), eski = vec3(0.235, 0.190, 0.128), toprak = vec3(0.128, 0.084, 0.047);
  vec3 r = mix(kuru, eski, smoothstep(0.35, 0.65, l1)) * mix(vec3(1.0), jr, 0.9);
  r *= mix(0.62, 1.38, yM.b);                                   // kumaş tonu, yama
  float kab = smoothstep(0.54, 0.86, yM.g), cuk = 1.0 - smoothstep(0.12, 0.47, yM.g);
  r = mix(r, r * 1.22 + vec3(0.018, 0.015, 0.010), kab);        // sürtünen kabartılar solar
  float cu = 1.0 - yOy.b;
  // toz-toprak: kıvrımda, dikiş dibinde ve lekelerde birikir
  float k = clamp(smoothstep(0.46, 0.66, l1 * 0.55 + l2 * 0.5) * 0.6 + smoothstep(0.05, 0.4, cu) * 0.7 + cuk * 0.55, 0.0, 1.0) * (1.0 - kab * 0.6);
  r = mix(r, toprak * (0.75 + 0.5 * yJn.b), k * (0.8 - 0.25 * yJn.b));
  r = mix(r, vec3(0.47, 0.385, 0.255), smoothstep(0.25, 0.7, yM.r) * 0.8);   // dikiş ipi
  if (ip) {
    float bk = sin((vUv0.x * 9.0 + vUv0.y) * 18.85);
    r = vec3(0.36, 0.275, 0.155) * (0.62 + 0.38 * smoothstep(-0.6, 0.7, bk)) * (0.85 + 0.3 * l2);
  }
  r *= mix(0.4, 1.0, smoothstep(0.0, 1.0, yOy.b));
  yIsl = uYk.w * clamp(0.35 + (l2 - 0.5) * 2.0, 0.0, 1.0);
  diffuseColor.rgb = vColor.rgb * r * mix(1.0, 0.68, yIsl);
}
#endif
`;

/**
 * Yükleme ekranındayken her şeyi bir kez hazırla. Shader'lar oyunun gerçekten çizdiği
 * hedefe (rtScene) göre derlenmeli; ekrana göre derlenenler oyunda işe yaramıyor.
 */
export async function isit(oyun, sure = 4000) {
  tara(oyun);
  const r = oyun.renderer;
  const hedef = oyun.gfx?.q?.post ? (oyun.gfx.post?.rtScene ?? null) : null;
  const derle = (sahne) => {
    const eski = r.getRenderTarget();
    r.setRenderTarget(hedef);
    try {
      return r.compileAsync(sahne, oyun.camera);
    } finally {
      r.setRenderTarget(eski);
    }
  };
  try {
    await Promise.race([derle(oyun.scene), new Promise((f) => setTimeout(f, sure))]);
  } catch (e) {
    console.warn("ısıtma", e);
  }
}

/** Kamera arkasındakiler dahil sahneyi bir kez çizer: doku ve ağlar GPU'ya çıkar. */
export function tamCiz(oyun) {
  const acilan = [];
  oyun.scene.traverse((o) => {
    if (o.frustumCulled && (o.isMesh || o.isPoints || o.isLine)) {
      o.frustumCulled = false;
      acilan.push(o);
    }
  });
  try {
    oyun.frame();
  } finally {
    for (const o of acilan) o.frustumCulled = true;
  }
}

/** Sahneye sonradan girecek modelleri (at, eyer) yükleme ekranında bekler. */
export async function bekle(sozler, sure = 6000) {
  await Promise.race([
    Promise.allSettled(sozler.filter(Boolean)),
    new Promise((f) => setTimeout(f, sure)),
  ]);
  await new Promise((f) => setTimeout(f, 60));
}

// ------------------------------------------------------------ görüş dışı uykusu
// Bakış konisi kameranın gerçek görüşünden geniştir ve dönüş hızına göre dönülen
// yöne doğru uzar: asker/at ekrana girmeden önce canlanmış olur.
const PAY = 0.26; // ~15°
const ONGORU = 0.3; // saniye
const TAZELE = 0.25; // uyuyan askerin seyrek güncellenme aralığı
const bakis = { yatay: 1, dikey: 1, hiz: 0, yon: null, zoom: 1 };
const _tersV = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _yon = new THREE.Vector3();

export function bakisKur(kamera, dt) {
  kamera.updateWorldMatrix(true, false);
  _tersV.copy(kamera.matrixWorld).invert();
  kamera.getWorldDirection(_yon);
  const yon = Math.atan2(_yon.x, -_yon.z);
  if (bakis.yon !== null && dt > 0) {
    const fark = Math.atan2(Math.sin(yon - bakis.yon), Math.cos(yon - bakis.yon));
    // Dururken hemen sıfırlanmasın: kısa duraksamada askerler uyuyup uyanmasın.
    const h = fark / dt;
    bakis.hiz = Math.abs(h) > Math.abs(bakis.hiz) ? h : bakis.hiz + (h - bakis.hiz) * Math.min(1, dt * 4);
  }
  bakis.yon = yon;
  bakis.dikey = ((kamera.fov ?? 75) * Math.PI) / 360;
  bakis.yatay = Math.atan(Math.tan(bakis.dikey) * (kamera.aspect || 1.78));
  bakis.zoom = Math.tan(bakis.dikey) / 0.767;
}

/** Nokta (dünya) geniş bakış konisinde mi? pay=0 verilirse gerçek görüş alanı. */
export function bakista(nokta, r = 1.6, pay = PAY) {
  _p.copy(nokta).applyMatrix4(_tersV);
  const uzak = _p.length();
  if (uzak < r + 2.5) return true;
  const kure = Math.asin(Math.min(1, r / uzak));
  const a = Math.atan2(_p.x, -_p.z);
  const donus = pay === PAY ? Math.max(-1.6, Math.min(1.6, bakis.hiz * ONGORU)) : 0;
  const sag = bakis.yatay + pay + kure + Math.max(0, donus);
  const sol = bakis.yatay + pay + kure + Math.max(0, -donus);
  // Dik yukarı/aşağı bakışta yatay açı anlamını yitirir: görünür say.
  if (Math.abs(_yon.y) > 0.8) return _p.z < uzak * 0.3 + r;
  if (a > sag || a < -sol) return false;
  const b = Math.atan2(Math.abs(_p.y), Math.hypot(_p.x, _p.z));
  return b < bakis.dikey + pay + kure + 0.35;
}

/** Tam ayrıntılı asker ağı yalnız fark edileceği uzaklıkta gerekir. */
export function askerYakin(mesafe) {
  return mesafe * bakis.zoom < 38;
}

const _bos = () => {};
/** Asker görüş dışındaysa bu karenin animasyonunu atla. true = atlandı. */
export function askerUyku(s, durum, dt) {
  const uyur = s._lodGizli && !durum.dying && !s.death && s._klipKemik && s.mixer;
  if (uyur) {
    s._uyku = (s._uyku ?? Math.random() * TAZELE) + dt;
    if (s._uyku < TAZELE) {
      s._animDt = (s._animDt ?? 0) + dt;
      s.recoil = 0;
      // Kemik matrisleri de bu arada hesaplanmasın.
      if (!Object.hasOwn(s.body, "updateMatrixWorld")) s.body.updateMatrixWorld = _bos;
      return true;
    }
    s._uyku = 0;
    s._lodGizli = false; // bu kare tam güncelle
    s._uykuTaze = true;
  }
  if (Object.hasOwn(s.body, "updateMatrixWorld")) {
    delete s.body.updateMatrixWorld;
    s.root.updateMatrixWorld(true);
  }
  return false;
}

/** Güncellemeden sonra gizlilik bayrağını geri koy (bkz. askerUyku). */
export function askerSonra(s) {
  if (!s._uykuTaze) return;
  s._uykuTaze = false;
  s._lodGizli = true;
}

// Asker modellerinin sınır küresi elle verilmiş (geometry.boundingSphere); three.js her
// yeni asker için on binlerce köşeyi yeniden hesaplamasın.
const _kureHesap = THREE.SkinnedMesh.prototype.computeBoundingSphere;
THREE.SkinnedMesh.prototype.computeBoundingSphere = function () {
  const g = this.geometry.boundingSphere;
  if (g && g.radius === 1.6 && g.center.y === 0.9) {
    (this.boundingSphere ??= new THREE.Sphere()).copy(g);
    return;
  }
  _kureHesap.call(this);
};

// ------------------------------------------------------- aynı nesneleri birleştir
// Sahnede tek tek duran birebir aynı hareketsiz nesneler (toplar, çadırlar…) tek
// çizim çağrısında birleşir. Asılları yerinde kalır (çarpışma, oyun mantığı); yalnızca
// çizim sırasında atlanır. Biri hareket eder ya da kalkarsa sonraki karede yansır.
const ekLod = {};
let ikizler = new Map();
let derililer = [];
let _sonTara = -1e9;
let _taranan = null;
const _gizlenen = [];

function ikizAnahtari(o) {
  if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh || o.isBatchedMesh) return null;
  const m = o.material;
  if (Array.isArray(m) || m.transparent || !m.visible || o.morphTargetInfluences) return null;
  if (o.renderOrder || o.customDepthMaterial || Object.hasOwn(o, "onBeforeRender")) return null;
  const g = o.geometry;
  const n = g.index?.count ?? g.attributes.position?.count ?? 0;
  if (n < 600 || g.drawRange.count !== Infinity) return null;
  return `${g.uuid}|${m.uuid}|${o.castShadow}|${o.receiveShadow}`;
}

function gez(o, gruplar, deri) {
  if (o.isBone || o.isCamera || o.name === "esya-alani" || o.isInstancedMesh) return;
  if (o.isSkinnedMesh) deri.push(o);
  else if (o.geometry && o.material) {
    const k = ikizAnahtari(o);
    if (k) (gruplar.get(k) ?? gruplar.set(k, []).get(k)).push(o);
  }
  for (const c of o.children) gez(c, gruplar, deri);
}

function tara(oyun) {
  const gruplar = new Map();
  const deri = [];
  gez(oyun.scene, gruplar, deri);
  derililer = deri.filter((o) => !o.frustumCulled);
  if (_taranan !== oyun.scene) {
    ikizler = new Map();
    _taranan = oyun.scene;
  }
  for (const [k, e] of ikizler) {
    if ((gruplar.get(k)?.length ?? 0) >= 3) continue;
    for (const ag of e.aglar) {
      ag.removeFromParent();
      ag.dispose();
    }
    ikizler.delete(k);
  }
  for (const [k, uyeler] of gruplar) {
    if (uyeler.length < 3) continue;
    let e = ikizler.get(k);
    if (e && e.kapasite < uyeler.length) {
      for (const ag of e.aglar) {
        ag.removeFromParent();
        ag.dispose();
      }
      e = null;
    }
    if (!e) {
      const o = uyeler[0];
      const g = o.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      const sade = g.userData.sade ?? (o.material.name === "Krupp75" ? ekLod["krupp75_" + o.name] : null);
      const kapasite = uyeler.length + 8;
      const aglar = [g, ...(sade ?? []).filter(Boolean)].map((geo) => {
        const ag = new THREE.InstancedMesh(geo, o.material, kapasite);
        ag.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        ag.name = "ikiz";
        ag.frustumCulled = false; // ayıklama aşağıda tek tek yapılıyor
        ag.castShadow = o.castShadow;
        ag.receiveShadow = o.receiveShadow;
        ag.count = 0;
        ag.visible = false;
        ag.raycast = _bos;
        oyun.scene.add(ag);
        return ag;
      });
      e = { aglar, kapasite, r: g.boundingSphere.radius, merkez: g.boundingSphere.center };
      ikizler.set(k, e);
    }
    e.uyeler = uyeler;
  }
}

function gorunurMu(o, sahne) {
  for (; o; o = o.parent) {
    if (!o.visible) return false;
    if (o === sahne) return true;
  }
  return false;
}

function gizle(o) {
  _gizlenen.push(o, o.layers.mask);
  o.layers.mask = 0;
}

const _eski = new Float32Array(16);
const _s = new THREE.Vector3();
/** Çizimden hemen önce: ikizleri topla, görüş dışındaki derili modelleri atla. */
export function cizimOncesi(oyun) {
  const simdi = performance.now();
  if (simdi - _sonTara > 700 || _taranan !== oyun.scene) {
    _sonTara = simdi;
    tara(oyun);
  }
  if (oyun.ozelSahne) return;
  havuzGuncelle(oyun);
  for (const e of ikizler.values()) {
    for (const ag of e.aglar) {
      ag._n = 0;
      ag._degisti = false;
    }
    for (const o of e.uyeler) {
      if (!gorunurMu(o, oyun.scene)) continue;
      gizle(o);
      o.updateWorldMatrix(true, false);
      _merkez.copy(e.merkez).applyMatrix4(o.matrixWorld);
      const r = e.r * _s.setFromMatrixScale(o.matrixWorld).x;
      const uzak = _merkez.distanceTo(_kam.setFromMatrixPosition(oyun.camera.matrixWorld));
      const ekranda = bakista(_merkez, r, 0.05);
      if (!ekranda && (uzak > 50 + r || !bakista(_merkez, r * 6, 0.02))) continue;
      const z = uzak * bakis.zoom;
      const d = !ekranda ? 2 : z < Math.max(9, r * 7) ? 0 : z < Math.max(26, r * 22) ? 1 : 2;
      const ag = e.aglar[Math.min(d, e.aglar.length - 1)];
      const a = ag.instanceMatrix.array;
      const i = ag._n * 16;
      const m = o.matrixWorld.elements;
      _eski[0] = 0;
      for (let q = 0; q < 16; q++) {
        _eski[0] = m[q];
        if (a[i + q] !== _eski[0]) {
          a[i + q] = m[q];
          ag._degisti = true;
        }
      }
      ag._n++;
    }
    for (const ag of e.aglar) {
      ag.count = ag._n;
      ag.visible = ag._n > 0;
      if (ag._degisti) ag.instanceMatrix.needsUpdate = true;
    }
  }
  for (const o of derililer) {
    const k = o.skeleton?.bones[0];
    if (!k || !o.visible || !o.parent) continue;
    _merkez.setFromMatrixPosition(k.matrixWorld);
    const uzak = _merkez.distanceTo(_kam.setFromMatrixPosition(oyun.camera.matrixWorld));
    if (uzak < 3.5) continue;
    const ad = o.material.name ?? "";
    if (!bakista(_merkez, 2.6, 0.08)) gizle(o);
    // Atın kürk kabukları milimetrik: uzakta görünmez ama atı 8 kez çizdirir.
    else if (uzak * bakis.zoom > 16 && ad.startsWith("at_kurk_")) gizle(o);
  }
}

export function cizimSonrasi() {
  for (let i = 0; i < _gizlenen.length; i += 2) _gizlenen[i].layers.mask = _gizlenen[i + 1];
  _gizlenen.length = 0;
}
