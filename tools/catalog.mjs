import {marketPreview} from './market-preview.mjs';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { crc32 } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const maxBundleBytes = 2 * 1024 * 1024;
const maxResourceBytes = 96 * 1024 * 1024;
const maxResourceAssetBytes = 8 * 1024 * 1024;
const maxResourceAssets = 512;
const maxResourceJsonBytes = 32 * 1024;

function validateSvg(svg) {
  assert.ok(typeof svg === 'string' && Buffer.byteLength(svg) <= 8192, '图标 SVG 超过 8 KiB 或类型无效');
  const text = svg.trim();
  assert.ok(/^<svg\b/i.test(text) && /<\/svg>$/i.test(text), '图标须为完整 SVG');
  assert.doesNotMatch(text, /<\s*(?:script|foreignObject|image|iframe|object|embed|use)\b|\b(?:xlink:)?href\s*=|\bon[a-z]+\s*=|javascript\s*:|url\s*\(/i, '图标仅支持静态 SVG');
}

function validateIcons(icons) {
  if (icons === undefined) return;
  assert.ok(icons && typeof icons === 'object' && !Array.isArray(icons), '图标集合须为对象');
  assert.ok(Object.keys(icons).length <= 64, '插件图标超过 64 个');
  for (const [name, asset] of Object.entries(icons)) {
    assert.ok(name.length <= 64 && /^[a-z0-9_]+(?::[a-z0-9_-]+)?$/.test(name), '图标名无效');
    assert.ok(asset && typeof asset === 'object' && !Array.isArray(asset) &&
      Object.keys(asset).every(field => ['svg', 'filledSvg', 'monochrome'].includes(field)), '图标定义无效');
    validateSvg(asset.svg);
    if (asset.filledSvg !== undefined) validateSvg(asset.filledSvg);
    assert.ok(asset.monochrome === undefined || typeof asset.monochrome === 'boolean', '图标 monochrome 须为布尔值');
  }
}

function https(value) {
  const url = new URL(value);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.username + url.password + url.hash, '');
  assert.ok(!url.port || url.port === '443');
  return url;
}

export function requiredFeatures(value) {
  assert.ok(value === undefined || (Array.isArray(value) && value.length <= 64));
  for (const name of value ?? []) assert.match(name, /^[a-zA-Z][a-zA-Z0-9]{0,63}$/);
  return [...new Set(value ?? [])].sort();
}

function validateLocales(locales, fields) {
  if(locales===undefined)return;
  assert.ok(locales && typeof locales==='object' && !Array.isArray(locales) && Object.keys(locales).length<=16);
  for(const [locale,values] of Object.entries(locales)){
    assert.match(locale,/^[a-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/);
    assert.ok(values && typeof values==='object' && !Array.isArray(values));
    for(const [key,text] of Object.entries(values))assert.ok(fields[key] && typeof text==='string' && text.trim() && text.length<=fields[key] && !/[\x00-\x1f\x7f]/.test(text),'翻译字段无效');
  }
}

export function validateEntry(entry) {
  validateLocales(entry.locales,{name:100,summary:512,description:65536,changelog:32768});
  assert.match(entry.id, /^[a-z0-9]+([._-][a-z0-9]+)+$/);
  assert.ok(entry.id.length <= 64);
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(entry.version);
  assert.ok(version, '版本须符合 SemVer');
  for (const identifier of version[4]?.split('.') ?? []) {
    assert.ok(!/^0\d+$/.test(identifier), '预发布数字标识不能以零开头');
  }
  const channel=entry.channel??(version[4]?'preview':'stable');
  assert.ok(['stable','preview'].includes(channel));
  assert.ok(channel!=='stable'||!version[4],'测试版本不能声明稳定渠道');
  assert.ok(entry.withdrawn===undefined||typeof entry.withdrawn==='boolean');
  assert.ok(entry.withdrawnVersions===undefined||(Array.isArray(entry.withdrawnVersions)&&entry.withdrawnVersions.length<=128&&entry.withdrawnVersions.every(v=>typeof v==='string'&&/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?$/.test(v))));
  assert.ok(entry.reason===undefined||(typeof entry.reason==='string'&&entry.reason.length<=1024));
  assert.ok(Number.isInteger(entry.apiVersion) && entry.apiVersion >= 1);
  assert.ok(entry.type === undefined || entry.type === 'resources', '目录条目类型无效');
  for (const [key, max] of Object.entries({ name: 100, author: 100, summary: 512 })) {
    assert.ok(typeof entry[key] === 'string' && entry[key].length > 0 && entry[key].length <= max, key);
  }
  for (const [key, max] of Object.entries({ description: 65536, changelog: 32768 })) {
    assert.ok(entry[key] === undefined || (typeof entry[key] === 'string' && entry[key].length <= max), key);
  }
  assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  const repo = https(entry.repository);
  assert.equal(repo.hostname, 'github.com');
  assert.match(repo.pathname, /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/);
  const asset = https(entry.packageUrl);
  assert.equal(asset.hostname, 'github.com');
  assert.ok(asset.pathname.startsWith(`${repo.pathname.replace(/\/$/, '')}/releases/download/`));
  assert.ok(asset.pathname.endsWith('.fluxplugin'));
  for (const [key, max] of Object.entries({ categories: 16, screenshots: 8 })) {
    assert.ok(Array.isArray(entry[key] ?? []) && (entry[key] ?? []).length <= max, key);
    assert.ok((entry[key] ?? []).every(value => typeof value === 'string' && value.length <= 4096), key);
  }
  for (const image of entry.screenshots ?? []) https(image);
  assert.ok(entry.icon === undefined || (typeof entry.icon === 'string' && entry.icon.length <= 64));
  if (entry.iconSvg !== undefined) validateSvg(entry.iconSvg);
  if (entry.iconMonochrome !== undefined) {
    assert.ok(entry.iconSvg !== undefined && typeof entry.iconMonochrome === 'boolean', '图标颜色模式须随 SVG 提供');
  }
  if(Object.hasOwn(entry,'publisherKeyFingerprint'))assert.ok(entry.publisherKeyFingerprint===null||/^[a-f0-9]{64}$/.test(entry.publisherKeyFingerprint),'发布者指纹无效');
  if(entry.permissionsSummary!==undefined){
    const summary=entry.permissionsSummary;assert.ok(summary&&typeof summary==='object'&&!Array.isArray(summary));
    assert.deepEqual(Object.keys(summary).sort(),['linkHosts','networkHosts','permissions']);
    for(const [key,limit] of [['permissions',32],['networkHosts',32],['linkHosts',32]]){
      assert.ok(Array.isArray(summary[key])&&summary[key].length<=limit&&summary[key].every(v=>typeof v==='string'&&v.length<=253),'权限摘要无效');
      assert.deepEqual(summary[key],[...new Set(summary[key])].sort(),'权限摘要须排序去重');
    }
  }
  requiredFeatures(entry.requiredFeatures);
  return entry;
}

function readStoredZip(bytes) {
  assert.ok(Buffer.isBuffer(bytes), '资源包须为字节流');
  const length = bytes.byteLength;
  assert.ok(length >= 22, '资源包 ZIP 过小');
  assert.ok(length <= maxResourceBytes, '资源包过大');
  let eocd = -1;
  for (let i = length - 22; i >= Math.max(0, length - 22 - 0xffff); i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, '资源包缺少 ZIP 结束记录');
  assert.equal(bytes.readUInt16LE(eocd + 4), 0, 'ZIP 不支持分卷');
  assert.equal(bytes.readUInt16LE(eocd + 6), 0, 'ZIP 不支持分卷');
  const entries = bytes.readUInt16LE(eocd + 8);
  assert.equal(entries, bytes.readUInt16LE(eocd + 10), 'ZIP 条目数不一致');
  const directorySize = bytes.readUInt32LE(eocd + 12);
  const directoryOffset = bytes.readUInt32LE(eocd + 16);
  const commentLength = bytes.readUInt16LE(eocd + 20);
  assert.ok(entries >= 1 && entries <= maxResourceAssets + 2, '资源包条目数量无效');
  assert.equal(directoryOffset + directorySize + 22 + commentLength, length, 'ZIP 中央目录越界');

  const files = new Map();
  let manifestOffset = -1;
  let assetCount = 0;
  let position = directoryOffset;
  for (let index = 0; index < entries; index += 1) {
    assert.equal(bytes.readUInt32LE(position), 0x02014b50, 'ZIP 中央目录条目无效');
    const flags = bytes.readUInt16LE(position + 8);
    const method = bytes.readUInt16LE(position + 10);
    const crc = bytes.readUInt32LE(position + 16);
    const compressedSize = bytes.readUInt32LE(position + 20);
    const size = bytes.readUInt32LE(position + 24);
    const nameLength = bytes.readUInt16LE(position + 28);
    const extraLength = bytes.readUInt16LE(position + 30);
    const entryCommentLength = bytes.readUInt16LE(position + 32);
    const diskStart = bytes.readUInt16LE(position + 34);
    const externalAttributes = bytes.readUInt32LE(position + 38);
    const localOffset = bytes.readUInt32LE(position + 42);
    assert.ok(position + 46 + nameLength + extraLength + entryCommentLength <= directoryOffset + directorySize, 'ZIP 条目头越界');
    let name;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(position + 46, position + 46 + nameLength));
    } catch {
      assert.fail('ZIP 条目名称须为 UTF-8');
    }
    assert.equal(diskStart, 0, 'ZIP 不支持分卷条目');
    assert.ok([0, 0x8, 0x800, 0x808].includes(flags), 'ZIP 条目标志无效');
    assert.equal(method, 0, '资源包条目须为未压缩存储');
    assert.equal(compressedSize, size, 'ZIP 条目压缩大小不一致');
    const mode = (externalAttributes >>> 16) & 0xf000;
    assert.ok(mode === 0 || mode === 0x8000, 'ZIP 条目须为普通文件');
    assert.equal(externalAttributes & 0x18, 0, 'ZIP 条目属性无效');

    const metadata = name === 'plugin.json' || name === 'publisher.json';
    if (metadata) {
      assert.ok(size <= maxResourceJsonBytes, `ZIP 清单超过大小上限：${name}`);
    } else {
      assert.ok(name.startsWith('assets/'), `ZIP 条目路径无效：${name}`);
      assert.ok(resourceAssetPath(name.slice('assets/'.length)), `ZIP 素材路径无效：${name}`);
      assetCount += 1;
      assert.ok(assetCount <= maxResourceAssets, '素材数量超过上限');
      assert.ok(size <= maxResourceAssetBytes, `ZIP 素材超过大小上限：${name}`);
    }
    assert.ok(localOffset + 30 <= directoryOffset, `ZIP 条目位置无效：${name}`);

    assert.equal(bytes.readUInt32LE(localOffset), 0x04034b50, `ZIP 条目头无效：${name}`);
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localCrc = bytes.readUInt32LE(localOffset + 14);
    const localCompressedSize = bytes.readUInt32LE(localOffset + 18);
    const localSize = bytes.readUInt32LE(localOffset + 22);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    let localName;
    try {
      localName = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength));
    } catch {
      assert.fail('ZIP 条目名称须为 UTF-8');
    }
    assert.equal(localName, name, `ZIP 条目名称不一致：${name}`);
    assert.equal(localFlags, flags, `ZIP 条目标志不一致：${name}`);
    assert.equal(localMethod, 0, '资源包条目须为未压缩存储');
    const hasDescriptor = (flags & 0x8) !== 0;
    if (!hasDescriptor) {
      assert.equal(localCrc, crc, `ZIP 条目 CRC 不一致：${name}`);
      assert.equal(localCompressedSize, compressedSize, `ZIP 条目大小不一致：${name}`);
      assert.equal(localSize, size, `ZIP 条目大小不一致：${name}`);
    }
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    assert.ok(dataOffset + size <= directoryOffset, `ZIP 条目数据越界：${name}`);
    const content = bytes.subarray(dataOffset, dataOffset + size);
    assert.equal(crc32(content), crc, `ZIP 条目 CRC 不匹配：${name}`);
    assert.ok(!files.has(name), `ZIP 条目重复：${name}`);
    files.set(name, content);
    if (name === 'plugin.json') manifestOffset = localOffset;
    position += 46 + nameLength + extraLength + entryCommentLength;
  }
  assert.equal(position, directoryOffset + directorySize, 'ZIP 中央目录长度无效');
  assert.ok(files.has('plugin.json'), '资源包缺少 plugin.json');
  assert.ok(assetCount > 0, '资源包缺少素材');
  return { files, manifestOffset };
}

function resourceAssetPath(path) {
  return typeof path === 'string' &&
    path.length > 0 &&
    !/[\\:\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..') &&
    Buffer.byteLength(path) <= 0xffff - 'assets/'.length;
}

function validateResourceManifest(manifest, entry) {
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), '资源清单须为 JSON 对象');
  const fields = new Set(['id', 'name', 'version', 'author', 'description', 'homepage', 'icon', 'schema', 'apiVersion', 'type', 'requiredFeatures', 'locales']);
  for (const key of Object.keys(manifest)) assert.ok(fields.has(key), `资源清单不接受字段 ${key}`);
  assert.equal(manifest.type, 'resources', '资源清单 type 须为 resources');
  assert.equal(manifest.schema, 12, '资源清单需要 schema 12');
  assert.equal(manifest.apiVersion, 2, '资源清单需要 API 2');
  assert.ok(typeof manifest.id === 'string' && manifest.id.length <= 64, '资源清单 ID 无效');
  assert.match(manifest.id, /^[a-z0-9]+([._-][a-z0-9]+)+$/);
  assert.equal(manifest.id, entry.id, '资源清单 ID 与条目不一致');
  assert.ok(typeof manifest.version === 'string', '资源清单版本无效');
  assert.match(manifest.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  assert.equal(manifest.version, entry.version, '资源清单版本与条目不一致');
  assert.equal(entry.apiVersion, manifest.apiVersion, '资源条目 API 版本与清单不一致');
  assert.equal(entry.type, 'resources', '资源包条目须声明 type=resources');
  assert.deepEqual(requiredFeatures(manifest.requiredFeatures), ['resourcePlugins'], '资源清单须仅声明 resourcePlugins');
  assert.deepEqual(requiredFeatures(entry.requiredFeatures), ['resourcePlugins'], '资源条目须仅声明 resourcePlugins');
  assert.ok(typeof manifest.name === 'string' && manifest.name.length > 0 && manifest.name.length <= 40, '资源清单名称无效');
  assert.ok(typeof manifest.author === 'string' && manifest.author.length > 0 && manifest.author.length <= 40, '资源清单作者无效');
  assert.ok(manifest.description === undefined || (typeof manifest.description === 'string' && manifest.description.length <= 200), '资源清单描述无效');
  assert.ok(manifest.icon === undefined || (typeof manifest.icon === 'string' && manifest.icon.length <= 40), '资源清单图标无效');
  if (manifest.homepage !== undefined) https(manifest.homepage);
  if (manifest.locales !== undefined) validateLocales(manifest.locales, { name: 40, description: 200 });
}

function validateResourcePackage(bytes, entry) {
  assert.ok(bytes.byteLength <= maxResourceBytes, '资源包过大');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, '摘要不匹配');
  const { files, manifestOffset } = readStoredZip(bytes);
  assert.equal(manifestOffset, 0, '资源包首条目须为 plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get('plugin.json')));
  } catch {
    assert.fail('plugin.json 须为 UTF-8 JSON');
  }
  validateResourceManifest(manifest, entry);
}

export function validatePackage(bytes, entry) {
  if (entry.type === 'resources') {
    validateResourcePackage(bytes, entry);
    return;
  }
  assert.ok(bytes.byteLength <= maxBundleBytes, '插件包过大');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, '摘要不匹配');
  const bundle = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const {manifest,files} = bundle;
  validateIcons(bundle.icons);
  verifyPublisher(bundle);
  const preview=marketPreview(bundle);
  if (entry.iconSvg !== undefined) {
    assert.equal(entry.iconSvg.trim(), preview.iconSvg?.trim(), '目录主图标与插件包不一致');
    assert.equal(entry.iconMonochrome ?? true, preview.iconMonochrome, '目录图标颜色模式与插件包不一致');
    if (entry.icon !== undefined) assert.equal(entry.icon, manifest.icon, '目录主图标名称与插件包不一致');
  }
  if(entry.permissionsSummary!==undefined)assert.deepEqual(entry.permissionsSummary,preview.permissionsSummary,'目录权限摘要与插件包不一致');
  if(Object.hasOwn(entry,'publisherKeyFingerprint'))assert.equal(entry.publisherKeyFingerprint,preview.publisherKeyFingerprint,'目录发布者与插件包不一致');
  assert.equal(manifest.id, entry.id);
  assert.equal(manifest.version, entry.version);
  assert.equal(manifest.apiVersion, entry.apiVersion);
  assert.ok(Number.isInteger(manifest.schema) && manifest.schema >= 8 && manifest.schema <= 12, '不支持的清单版本');
  assert.ok(manifest.apiVersion === 1 || manifest.apiVersion === 2, '不支持的脚本 API 版本');
  if (manifest.apiVersion === 2) {
    assert.ok(manifest.schema >= 9, 'API 2 需要 schema 9 或更高版本');
    assert.equal(manifest.auth, undefined, 'API 2 使用 permissions 声明公共能力');
  }
  const features = requiredFeatures(manifest.requiredFeatures);
  assert.ok((manifest.pages?.length??0)<=(features.includes('extendedPages')?32:16),'页面数量超过已声明能力');
  if(manifest.storage!==undefined){
    const storage=manifest.storage;
    assert.ok(manifest.schema>=12 && manifest.apiVersion===2 && features.includes('storageScopes'));
    assert.ok(storage && typeof storage==='object' && !Array.isArray(storage) && Object.keys(storage).every(k=>['default','scopes'].includes(k)));
    assert.ok(Array.isArray(storage.scopes) && storage.scopes.length>=1 && storage.scopes.length<=2 && new Set(storage.scopes).size===storage.scopes.length);
    assert.ok(storage.scopes.every(s=>['shared','account'].includes(s)) && storage.scopes.includes(storage.default));
    assert.ok(!storage.scopes.includes('account') || manifest.permissions?.identity===true);
  }
  if (features.includes('accountDataMigration')) {
    assert.ok(manifest.permissions?.identity && (manifest.storage ? manifest.storage.scopes.includes('account') : manifest.permissions?.forum?.length ||
      manifest.tasks?.length || manifest.permissions?.notifications || features.includes('navigationBadge')),
    '账号数据迁移需要 identity 和账号分区能力');
  }
  if(manifest.locales!==undefined){
    assert.ok(features.includes('manifestLocalization'),'清单翻译须声明 manifestLocalization');
    const fields={name:40,...(manifest.description!==undefined?{description:200}:{})};
    for(const p of manifest.pages??[]){fields['pages.'+p.id+'.title']=40;if(p.navigation)fields['pages.'+p.id+'.navigation.label']=12;}
    for(const t of manifest.tasks??[])fields['tasks.'+t.id+'.title']=80;
    for(const p of manifest.preferences??[]){fields['preferences.'+p.key+'.title']=80;for(const key of Object.keys(p.options??{}))fields['preferences.'+p.key+'.options.'+key]=80;}
    validateLocales(manifest.locales,fields);
  }
  const permissions = manifest.permissions ?? {};
  if(manifest.dataVersion!==undefined)assert.ok(Number.isInteger(manifest.dataVersion)&&manifest.dataVersion>=1&&manifest.dataVersion<=1000000&&features.includes('dataMigrations'));
  if(manifest.preferences!==undefined){
    assert.ok(features.includes('pluginPreferences')&&Array.isArray(manifest.preferences)&&manifest.preferences.length<=24);
    assert.equal(new Set(manifest.preferences.map(p=>p.key)).size,manifest.preferences.length);
    for(const field of manifest.preferences){
      assert.match(field.key,/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);assert.ok(typeof field.title==='string'&&field.title.trim()&&field.title.length<=80);
      assert.ok(['toggle','text','choice'].includes(field.type));
      if(field.type==='toggle')assert.ok(field.default===undefined||typeof field.default==='boolean');
      else if(field.type==='text')assert.ok(field.default===undefined||(typeof field.default==='string'&&field.default.length<=512));
      else assert.ok(typeof field.default==='string'&&field.options&&Object.hasOwn(field.options,field.default));
    }
  }
  if (manifest.tasks !== undefined || 'background' in permissions || 'notifications' in permissions || features.includes('navigationBadge')) {
    assert.ok(manifest.schema >= 12 && manifest.apiVersion === 2, '任务、通知和角标需要 schema 12 和 API 2');
    for (const name of ['background','notifications']) assert.ok(!(name in permissions) || typeof permissions[name] === 'boolean');
    const tasks = manifest.tasks === undefined ? [] : manifest.tasks;
    assert.ok(Array.isArray(tasks) && tasks.length <= 4);
    assert.equal(new Set(tasks.map(t=>t.id)).size,tasks.length,'任务 ID 重复');
    for(const task of tasks) {
      assert.deepEqual(Object.keys(task).sort(), ['id','title']); assert.match(task.id,/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
      assert.ok(typeof task.title === 'string' && task.title.trim() && task.title.length <= 80);
    }
    assert.ok(!permissions.background || tasks.length, '后台权限需要任务');
    assert.ok(!tasks.length || features.includes('scheduledTasks'), '须声明 scheduledTasks');
    assert.ok(!permissions.notifications || features.includes('localNotifications'), '须声明 localNotifications');
    assert.ok(!features.includes('navigationBadge') || manifest.pages?.some(p=>p.navigation), '角标需要导航页面');
  }
  if (features.length) assert.ok(manifest.schema >= 10, '能力声明需要 schema 10');
  assert.deepEqual(features, requiredFeatures(entry.requiredFeatures), '索引与清单能力声明不一致');
  if (manifest.permissions?.forum !== undefined) {
    assert.ok(manifest.schema >= 11 && manifest.apiVersion === 2, '论坛权限需要 schema 11 和 API 2');
    assert.ok(Array.isArray(manifest.permissions.forum), '论坛权限须为数组');
    if (manifest.permissions.forum.length) assert.ok(features.includes('forumRead'), '须声明 forumRead');
  }
  if (manifest.card?.page !== undefined) {
    assert.ok(features.includes('cardNavigation') && manifest.pages?.some(p=>p.id===manifest.card.page && p.presentation!=='modal'), '卡片入口须引用普通页面并声明 cardNavigation');
  }
  for (const page of manifest.pages ?? []) {
    if (page.appBar !== undefined) {
      assert.ok(features.includes('pageChrome') && page.appBar && typeof page.appBar === 'object' && !Array.isArray(page.appBar), '标题栏须声明 pageChrome');
      assert.ok(Object.keys(page.appBar).length > 0 && Object.entries(page.appBar).every(([key,value]) => ['title','actions'].includes(key) && typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value)), '标题栏须引用合法组件');
    }
    if (page.navigation === undefined) continue;
    assert.ok(manifest.schema >= 11 && page.presentation !== 'modal', '导航入口需要 schema 11 的普通页面');
    assert.ok(features.includes('navigationEntries'), '须声明 navigationEntries');
    assert.ok(typeof page.navigation?.label === 'string' && page.navigation.label.trim().length > 0 && page.navigation.label.length <= 12, '导航标签无效');
  }
  assert.ok(Buffer.byteLength(JSON.stringify(manifest)) <= 32 * 1024);
  for (const [key, limit] of [['ui', 256 * 1024], ['script', 512 * 1024]]) {
    const name = manifest[key];
    assert.ok(typeof name === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(name) && !/[?#\\]/.test(name));
    assert.ok(name.split('/').every(part => {
      const decoded = decodeURIComponent(part);
      return decoded && decoded !== '.' && decoded !== '..' && !/[/\\]/.test(decoded);
    }));
    assert.ok(typeof files[name] === 'string' && Buffer.byteLength(files[name]) <= limit);
  }
  new Script(files[manifest.script], { filename: manifest.script });
}

function canonical(value){
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  assert.ok(typeof value!=='number'||Number.isSafeInteger(value));return JSON.stringify(value);
}
export function iconsDigest(icons) {
  return createHash('sha256').update(canonical(icons)).digest('hex');
}
function verifyPublisher(bundle){
  if (Object.hasOwn(bundle, 'icons') || Object.hasOwn(bundle.manifest, 'iconsSha256')) {
    assert.ok(bundle.icons && typeof bundle.icons === 'object' && !Array.isArray(bundle.icons), '缺少清单声明的图标集合');
    assert.equal(bundle.manifest.iconsSha256, iconsDigest(bundle.icons), '插件图标与清单摘要不一致');
  }
  const publisher=bundle.publisher;if(!publisher)return;
  assert.equal(publisher.algorithm,'RSA-SHA256');
  const hash=value=>createHash('sha256').update(value).digest('hex');
  const key=raw=>{const k=createPublicKey({key:raw,format:'jwk'}),bits=k.asymmetricKeyDetails?.modulusLength;
    assert.ok(raw.kty==='RSA'&&raw.e==='AQAB'&&bits>=2048&&bits<=4096);return k;};
  const check=(k,text,signature)=>{assert.ok(typeof signature==='string'&&signature.length<=1024&&/^[A-Za-z0-9_-]+$/.test(signature));
    assert.ok(verify('RSA-SHA256',Buffer.from(text),key(k),Buffer.from(signature,'base64url')),'插件签名无效');};
  const {manifest:m,files:f}=bundle;
  check(publisher.key,'fluxdo-package-v1\n'+hash(canonical(m))+'\n'+hash(f[m.ui])+'\n'+hash(f[m.script])+'\n',publisher.signature);
  if(publisher.rotation)check(publisher.rotation.key,'fluxdo-key-v1\n'+hash(canonical({kty:'RSA',n:publisher.key.n,e:publisher.key.e}))+'\n',publisher.rotation.signature);
}

export function validateRelease(entry, release) {
  const channel=entry.channel??(entry.version.includes('-')?'preview':'stable');
  assert.equal(release.draft, false, '市场不能引用草稿发行版');
  assert.equal(release.prerelease, channel==='preview', 'GitHub 预发布状态与市场渠道不一致');
  assert.ok(release.assets?.some(asset=>asset.browser_download_url===entry.packageUrl), '发行版缺少市场声明的附件');
}

export function validateCatalogTransition(previous, next) {
  const stable = entries => entries.filter(entry =>
    (entry.channel ?? (entry.version.includes('-') ? 'preview' : 'stable')) === 'stable');
  const current = new Set(stable(next.plugins).map(entry => entry.id));
  for (const entry of stable(previous.plugins)) {
    assert.ok(entry.withdrawn || current.has(entry.id),
      `${entry.id} 的正式版条目不能被测试版替换；撤回时保留正式条目并标记 withdrawn`);
  }
}

async function verifyPackage(entry, {preview = false} = {}) {
  const url = new URL(entry.packageUrl);
  const parts=url.pathname.split('/');
  const release=await fetch(`https://api.github.com/repos/${parts[1]}/${parts[2]}/releases/tags/${encodeURIComponent(decodeURIComponent(parts[5]))}`, {
    headers:{Accept:'application/vnd.github+json',...(process.env.GITHUB_TOKEN?{Authorization:'Bearer '+process.env.GITHUB_TOKEN}:{})},
    signal:AbortSignal.timeout(30000),
  });
  assert.equal(release.status,200,`${entry.id} 无法核对发行版渠道`);
  validateRelease(entry,await release.json());
  const response = await fetch(entry.packageUrl, { signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200, `${entry.id} 下载失败`);
  const limit = entry.type === 'resources' ? maxResourceBytes : maxBundleBytes;
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    assert.ok(size <= limit, '插件包过大');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  validatePackage(bytes, entry);
  if (preview && entry.type === 'resources') throw new Error('资源插件不支持刷新预览');
  return preview ? {...entry, ...marketPreview(JSON.parse(bytes))} : entry;
}

export async function buildCatalog({ check = false, verify = false, preview = false } = {}) {
  assert.ok(!check || !preview, "--check 不写入预览摘要");
  const names = (await readdir(resolve(root, 'entries'))).filter(name => name.endsWith('.json')).sort();
  assert.ok(names.length <= 1000);
  const entries = [];
  for (const name of names) {
    let entry = validateEntry(JSON.parse(await readFile(resolve(root, 'entries', name), 'utf8')));
    const channel=entry.channel??(entry.version.includes('-')?'preview':'stable');
    assert.equal(name, `${entry.id}${channel==='preview'?'.preview':''}.json`);
    assert.ok(!entries.some(previous => previous.id === entry.id && (previous.channel??(previous.version.includes('-')?'preview':'stable'))===channel), '重复插件 ID 与渠道');
    if (verify || preview) entry = await verifyPackage(entry, {preview});
    if (preview) await writeFile(resolve(root, 'entries', name), JSON.stringify(entry, null, 2) + '\n');
    entries.push(entry);
  }
  const output = JSON.stringify({ schemaVersion: 1, name: 'FluxDO 元宇宙市场', plugins: entries }, null, 2) + '\n';
  assert.ok(Buffer.byteLength(output) <= 1024 * 1024);
  const target = resolve(root, 'index.json');
  if (check) assert.equal((await readFile(target, 'utf8')).replaceAll('\r\n', '\n'), output, '请重新生成 index.json');
  else await writeFile(target, output);
  console.log(`已校验 ${entries.length} 个市场条目`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildCatalog({ check: process.argv.includes('--check'), verify: process.argv.includes('--verify-packages'), preview: process.argv.includes('--refresh-preview') });
}
