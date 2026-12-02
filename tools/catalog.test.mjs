import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import {readFileSync} from 'node:fs';
import { iconsDigest, validateEntry, validatePackage, validateRelease, validateCatalogTransition } from './catalog.mjs';

const manifest = { schema: 8, apiVersion: 1, id: 'example.plugin', version: '1.0.0', ui: 'ui.rfwtxt', script: 'main.js' };
const bytes = Buffer.from(JSON.stringify({ manifest, files: { 'ui.rfwtxt': 'import fluxdo; widget Card = Gap();', 'main.js': 'fluxdo.on("card.load", () => {});' } }));
const entry = {
  id: manifest.id, version: manifest.version, apiVersion: 1, name: '示例', author: 'example', summary: '示例插件',
  repository: 'https://github.com/example/plugin',
  packageUrl: 'https://github.com/example/plugin/releases/download/v1.0.0/plugin.fluxplugin',
  sha256: createHash('sha256').update(bytes).digest('hex'), categories: [], screenshots: [],
};
test('市场渠道必须与 GitHub 发行版预发布标记一致',()=>{
  const release={draft:false,prerelease:false,assets:[{browser_download_url:entry.packageUrl}]};
  validateRelease(entry,release);
  assert.throws(()=>validateRelease(entry,{...release,prerelease:true}));
  validateRelease({...entry,channel:'preview'},{...release,prerelease:true});
  assert.throws(()=>validateRelease(entry,{...release,draft:true}));
  assert.throws(()=>validateRelease(entry,{...release,assets:[]}));
});
test('发布测试版保留正式条目，撤回需要显式声明', () => {
  const previous = {plugins: [entry]};
  const preview = {...entry, version: '2.0.0', channel: 'preview'};
  validateCatalogTransition(previous, {plugins: [entry, preview]});
  validateCatalogTransition(previous, {plugins: [{...entry, version: '1.1.0'}, preview]});
  assert.throws(() => validateCatalogTransition(previous, {plugins: [preview]}), /正式版条目/);
  assert.throws(() => validateCatalogTransition(previous, {plugins: []}), /正式版条目/);
  validateCatalogTransition(previous, {plugins: [{...entry, withdrawn: true}, preview]});
  validateCatalogTransition({plugins: [{...entry, withdrawn: true}]}, {plugins: [preview]});
  validateCatalogTransition({plugins: [preview]}, {plugins: [preview]});
});
test('校验目录与插件包身份', () => {
  validateEntry(entry);
  validatePackage(bytes, entry);
});

test('目录主图标、颜色模式与包内图标必须匹配签名清单中的摘要', () => {
  const svg = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>';
  const icons = {badge: {svg, monochrome: false}};
  const bundle = {...JSON.parse(bytes), manifest: {...manifest, icon: 'badge', iconsSha256: iconsDigest(icons)}, icons};
  const preview = marketPreview(bundle);
  assert.equal(preview.iconSvg, svg);
  assert.equal(preview.iconMonochrome, false);
  function check(candidate, fields = {}) {
    const data = Buffer.from(JSON.stringify(candidate));
    const record = {...entry, ...preview, ...fields, sha256: createHash('sha256').update(data).digest('hex')};
    validateEntry(record);
    validatePackage(data, record);
  }
  check(bundle);
  assert.throws(() => check(bundle, {iconMonochrome: true}), /颜色模式/);
  assert.throws(() => check(bundle, {icon: 'other'}), /主图标名称/);
  assert.throws(() => check(bundle, {iconSvg: svg.replace('r="9"', 'r="6"')}), /主图标/);
  assert.throws(() => check({...bundle, icons: {}}), /清单摘要/);
  assert.throws(() => check({...bundle, manifest}), /清单摘要/);
  assert.throws(() => validateEntry({...entry, iconMonochrome: true}), /随 SVG/);
});

test('市场和清单的本地化只允许显示字段',()=>{
  validateEntry({...entry,locales:{en:{name:'Example',summary:'A plugin'}}});
  for(const locales of [{en:{packageUrl:'https://evil.example'}},{en:{name:'\n'}},{en:['text']}])assert.throws(()=>validateEntry({...entry,locales}));
  const m={...manifest,name:'示例',schema:12,apiVersion:2,requiredFeatures:['manifestLocalization'],locales:{en:{name:'Example'}}};
  function check(manifest){const b=Buffer.from(JSON.stringify({manifest,files:JSON.parse(bytes).files}));validatePackage(b,{...entry,apiVersion:2,requiredFeatures:manifest.requiredFeatures,sha256:createHash('sha256').update(b).digest('hex')});}
  check(m);assert.throws(()=>check({...m,locales:{en:{'permissions.network':'evil.example'}}}));assert.throws(()=>check({...m,requiredFeatures:[]}));
});

test('整卡入口只能引用普通页面且必须声明能力',()=>{
  function check(change={}) {
    const m={...manifest,schema:12,apiVersion:2,requiredFeatures:['cardNavigation'],card:{widget:'Card',page:'home'},pages:[{id:'home',widget:'Home'}],...change};
    const data=Buffer.from(JSON.stringify({manifest:m,files:JSON.parse(bytes).files}));
    validatePackage(data,{...entry,apiVersion:2,requiredFeatures:m.requiredFeatures,sha256:createHash('sha256').update(data).digest('hex')});
  }
  check();
  for(const change of [{requiredFeatures:[]},{card:{widget:'Card',page:'absent'}},{pages:[{id:'home',presentation:'modal'}]}])assert.throws(()=>check(change));
});

test('页面标题栏须声明能力并引用合法组件名', () => {
  function check(change = {}) {
    const m = {...manifest, schema: 12, apiVersion: 2,
      requiredFeatures: ['pageChrome'],
      pages: [{id: 'home', widget: 'Home', appBar: {title: 'PageTitle', actions: 'PageActions'}}],
      ...change};
    const data = Buffer.from(JSON.stringify({manifest: m, files: JSON.parse(bytes).files}));
    validatePackage(data, {...entry, apiVersion: 2, requiredFeatures: m.requiredFeatures,
      sha256: createHash('sha256').update(data).digest('hex')});
  }
  check();
  assert.throws(() => check({requiredFeatures: []}));
  for (const appBar of [{}, [], null, {leading: 'Back'}, {title: ''}, {actions: 'bad-name'}, {title: 1}]) {
    assert.throws(() => check({pages: [{id: 'home', widget: 'Home', appBar}]}));
  }
});

test('实际调度清单与索引一致，拒绝漏报的后台授权和角标',()=>{
  const m=JSON.parse(readFileSync(new URL('../plugins/activity-feed/plugin.json',import.meta.url)));
  const files=Object.fromEntries([m.ui,m.script].map(name=>[name,readFileSync(new URL('../plugins/activity-feed/'+name,import.meta.url),'utf8')]));
  function check(overrides){const manifest={...m,...overrides}, bytes=Buffer.from(JSON.stringify({manifest,files}));validatePackage(bytes,{...manifest,sha256:createHash('sha256').update(bytes).digest('hex')});}
  check({});for(const change of [{schema:11},{tasks:[]},{pages:[]},{tasks:[...m.tasks,...m.tasks]},{requiredFeatures:['forumRead','navigationEntries']}])assert.throws(()=>check(change));
});

test('API 2 使用 schema 9 并拒绝旧授权声明', () => {
  function check(overrides) {
    const updated = { ...manifest, schema: 9, apiVersion: 2, ...overrides };
    const payload = JSON.parse(bytes);
    payload.manifest = updated;
    const encoded = Buffer.from(JSON.stringify(payload));
    validatePackage(encoded, { ...entry, apiVersion: updated.apiVersion,
      sha256: createHash('sha256').update(encoded).digest('hex') });
  }
  check({});
  assert.throws(() => check({schema: 8}));
  assert.throws(() => check({auth: {type: 'token'}}));
  assert.throws(() => check({apiVersion: 3}));
});
test('拒绝摘要或版本不匹配', () => {
  assert.throws(() => validatePackage(bytes, { ...entry, sha256: '0'.repeat(64) }));
  assert.throws(() => validatePackage(bytes, { ...entry, version: '2.0.0' }));
});
test('拒绝仓库外附件及无效目录', () => {
  assert.throws(() => validateEntry({ ...entry, packageUrl: 'https://example.org/plugin.fluxplugin' }));
  assert.throws(() => validateEntry({ ...entry, id: '../plugin' }));
  assert.throws(() => validateEntry({ ...entry, screenshots: ['http://example.org/image.png'] }));
});


test('schema 10 的必需能力必须与市场条目一致', () => {
  const payload=JSON.parse(bytes);
  payload.manifest={...manifest,schema:10,apiVersion:2,requiredFeatures:['virtualGrid','confirmationDialog']};
  const encoded=Buffer.from(JSON.stringify(payload));
  const record={...entry,apiVersion:2,requiredFeatures:['confirmationDialog','virtualGrid'],sha256:createHash('sha256').update(encoded).digest('hex')};
  validateEntry(record);validatePackage(encoded,record);
  assert.throws(()=>validatePackage(encoded,{...record,requiredFeatures:[]}));
  assert.throws(()=>validateEntry({...record,requiredFeatures:['bad.name']}));
});


test('schema 11 的导航和论坛声明与宿主能力一致', () => {
  function check(overrides = {}) {
    const payload = JSON.parse(bytes);
    payload.manifest = {...manifest, schema: 11, apiVersion: 2,
      requiredFeatures: ['forumRead', 'navigationEntries'], permissions: {forum: ['activity']},
      pages: [{id: 'activity', widget: 'Activity', navigation: {label: '动态'}}], ...overrides};
    const encoded = Buffer.from(JSON.stringify(payload));
    validatePackage(encoded, {...entry, apiVersion: payload.manifest.apiVersion,
      requiredFeatures: payload.manifest.requiredFeatures, sha256: createHash('sha256').update(encoded).digest('hex')});
  }
  check();
  assert.throws(() => check({schema: 10}));
  assert.throws(() => check({apiVersion: 1}));
  assert.throws(() => check({requiredFeatures: []}));
  assert.throws(() => check({pages: [{presentation: 'modal', navigation: {label: '动态'}}]}));
  assert.throws(() => check({pages: [{navigation: {label: ''}}]}));
});

test('渠道、撤回字段与签名校验',()=>{
 validateEntry({...entry,channel:'preview',version:'2.0.0-beta.1',withdrawn:true,withdrawnVersions:['1.0.0'],reason:'已撤回'});
 assert.throws(()=>validateEntry({...entry,channel:'stable',version:'2.0.0-beta.1'}));
 assert.throws(()=>validateEntry({...entry,withdrawn:'yes'}));
 const payload=JSON.parse(bytes);payload.publisher={algorithm:'RSA-SHA256',key:{kty:'RSA',n:'bad',e:'AQAB'},signature:'bad'};
 const bad=Buffer.from(JSON.stringify(payload));assert.throws(()=>validatePackage(bad,{...entry,sha256:createHash('sha256').update(bad).digest('hex')}));
});
import {marketPreview} from './market-preview.mjs';
test('权限预览从实际包推导，篡改摘要或发布者被拒绝，旧条目兼容', () => {
  const preview=marketPreview(JSON.parse(bytes));
  validatePackage(bytes,{...entry,...preview});
  assert.deepEqual(preview,{permissionsSummary:{permissions:['sandbox'],networkHosts:[],linkHosts:[]},publisherKeyFingerprint:null});
  assert.throws(()=>validatePackage(bytes,{...entry,...preview,permissionsSummary:{...preview.permissionsSummary,permissions:['identity','sandbox']}}),/摘要/);
  assert.throws(()=>validatePackage(bytes,{...entry,...preview,publisherKeyFingerprint:'a'.repeat(64)}),/发布者/);
  assert.throws(()=>validateEntry({...entry,permissionsSummary:{permissions:'invalid',networkHosts:[],linkHosts:[]}}));
  const m={permissions:{network:['a.example.org'],identity:true,credentials:{session:{}},payments:['linuxDoCredit'],forum:['profiles','following'],background:true,notifications:true,publicImages:true},tasks:[{id:'sync'}],links:[{host:'a.example.org'}]};
  assert.deepEqual(marketPreview({manifest:m}).permissionsSummary.permissions,
    ['background','foregroundTasks','forumFollowing','forumProfiles','identity','links','network','notifications','payments','publicImages','sandbox','serviceAccount']);
});

function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const localBytes = Buffer.concat(locals);
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(localBytes.length, 16);
  return Buffer.concat([localBytes, centralBytes, eocd]);
}

test('资源插件包按存储 ZIP 校验清单和条目', () => {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const resourceManifest = {
    id: 'com.example.stickers.resources',
    type: 'resources',
    schema: 12,
    apiVersion: 2,
    requiredFeatures: ['resourcePlugins'],
    name: '示例贴图素材',
    description: '示例资源包。',
    author: 'example',
    version: '0.1.0',
    icon: 'image',
  };
  const asset = ['assets/witch_judgment/远野汉娜.webp', Buffer.from([1, 2, 3, 4])];
  const make = (manifest = resourceManifest, assets = [asset]) => storedZip([
    ['plugin.json', JSON.stringify(manifest)],
    ...assets,
  ]);
  const resourceBytes = make();
  const resourceEntry = {
    ...entry,
    id: resourceManifest.id,
    version: resourceManifest.version,
    apiVersion: 2,
    type: 'resources',
    requiredFeatures: ['resourcePlugins'],
    sha256: hash(resourceBytes),
  };
  validateEntry(resourceEntry);
  validatePackage(resourceBytes, resourceEntry);

  const check = (manifest, assets = [asset]) => {
    const data = make(manifest, assets);
    validatePackage(data, {...resourceEntry, sha256: hash(data)});
  };
  check();
  assert.throws(() => check({...resourceManifest, schema: 11}), /schema 12/);
  assert.throws(() => check({...resourceManifest, apiVersion: 1}), /API 2/);
  assert.throws(() => check({...resourceManifest, type: 'plugin'}), /type/);
  assert.throws(() => check({...resourceManifest, id: 'other.plugin'}), /ID/);
  assert.throws(() => check({...resourceManifest, requiredFeatures: []}), /resourcePlugins/);
  assert.throws(() => check({...resourceManifest, ui: 'ui.rfwtxt'}), /不接受字段/);
  assert.throws(() => check(resourceManifest, []), /缺少素材/);
  assert.throws(() => validateEntry({...resourceEntry, type: 'plugin'}), /类型/);
  assert.throws(() => validatePackage(resourceBytes, {...resourceEntry, sha256: '0'.repeat(64)}), /摘要/);
  assert.throws(() => validatePackage(resourceBytes, {...resourceEntry, requiredFeatures: ['forumRead']}), /resourcePlugins/);
});
