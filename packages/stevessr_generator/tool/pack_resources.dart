import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:path/path.dart' as p;

import 'package_paths.dart';

/// 资源插件的单卷 ZIP 限额，与宿主安装器保持一致。
const _maxBytes = 96 * 1024 * 1024;
const _maxAssetBytes = 8 * 1024 * 1024;
const _maxAssets = 512;
const _maxJsonBytes = 32 * 1024;
final _unsafePathChars = RegExp(r'[\\:\x00-\x1f\x7f]');

/// 将资源插件目录打包为存储（不压缩）ZIP。
///
/// 条目为 `plugin.json`、可选的 `publisher.json` 与 `assets/` 下的素材，
/// 保留目录层级与 UTF-8 名称。默认读取包内的 `resource_plugin` 与
/// `assets/images/avater`，输出到 `build/stevessr-resources.fluxplugin`。
Future<void> main(List<String> args) async {
  if (args.length > 3) {
    _usage();
    return;
  }
  final resourceRoot = Directory(
    args.isNotEmpty ? args[0] : packagePath('resource_plugin'),
  ).absolute;
  final output = File(
    args.length > 1
        ? args[1]
        : packagePath('build/stevessr-resources.fluxplugin'),
  ).absolute;
  final assetsRoot = Directory(
    args.length > 2
        ? args[2]
        : packagePath('assets/images/avater'),
  ).absolute;

  final manifestFile = File(p.join(resourceRoot.path, 'plugin.json'));
  final manifest = await _readJsonObject(manifestFile);
  if (manifest['type'] != 'resources') {
    throw const FormatException('资源插件清单须声明 type=resources');
  }

  final publisherFile = File(p.join(resourceRoot.path, 'publisher.json'));
  final publisherType = await FileSystemEntity.type(
    publisherFile.path,
    followLinks: false,
  );
  Uint8List? publisher;
  if (publisherType != FileSystemEntityType.notFound) {
    if (publisherType != FileSystemEntityType.file) {
      throw const FormatException('publisher.json 须为普通文件');
    }
    publisher = await _readResourceFile(publisherFile, _maxJsonBytes);
    final value = jsonDecode(utf8.decode(publisher));
    if (value is! Map<String, dynamic> || value.isEmpty) {
      throw const FormatException('publisher.json 须为非空 JSON 对象');
    }
  }

  final assetsType = await FileSystemEntity.type(
    assetsRoot.path,
    followLinks: false,
  );
  if (assetsType != FileSystemEntityType.directory) {
    throw FormatException('素材目录无效：${assetsRoot.path}');
  }
  if (p.isWithin(assetsRoot.path, output.path)) {
    throw const FormatException('输出文件须位于素材目录之外');
  }
  final assets = <String, File>{};
  await for (final entry in assetsRoot.list(
    recursive: true,
    followLinks: false,
  )) {
    if (entry is Directory || p.basename(entry.path) == '.gitkeep') continue;
    if (entry is! File) throw FormatException('素材须为普通文件：${entry.path}');
    final path = p
        .split(p.relative(entry.path, from: assetsRoot.path))
        .join('/');
    if (!_isAssetPath(path) || assets.containsKey(path)) {
      throw FormatException('素材路径无效或重复：$path');
    }
    assets[path] = entry;
    if (assets.length > _maxAssets) {
      throw const FormatException('素材数量超过上限');
    }
  }
  if (assets.isEmpty) throw const FormatException('资源包缺少素材');

  await output.parent.create(recursive: true);
  final staging = await output.parent.createTemp('.fluxplugin-');
  try {
    final stagedFile = File(p.join(staging.path, 'package.zip'));
    final stream = OutputFileStream(stagedFile.path);
    try {
      final encoder = ZipEncoder()
        ..startEncode(
          stream,
          modified: DateTime.utc(1980),
        );
      void add(String name, Uint8List data) {
        if (stream.length + data.length > _maxBytes) {
          throw const FormatException('资源包超过大小上限');
        }
        encoder.add(
          ArchiveFile.bytes(name, data)..compression = CompressionType.none,
        );
      }

      add('plugin.json', await _readResourceFile(manifestFile, _maxJsonBytes));
      if (publisher != null) add('publisher.json', publisher);
      for (final path in assets.keys.toList()..sort()) {
        add(
          'assets/$path',
          await _readResourceFile(assets[path]!, _maxAssetBytes),
        );
      }
      encoder.endEncode();
    } finally {
      await stream.close();
    }
    // archive 会写入本地时区的 DOS 时间与 UT 扩展时间；统一改写为固定值，
    // 使不同时区的构建产出逐字节一致。
    final normalized = _normalizeTimestamps(await stagedFile.readAsBytes());
    await stagedFile.writeAsBytes(normalized, flush: true);
    if (await stagedFile.length() > _maxBytes) {
      throw const FormatException('资源包超过大小上限');
    }
    await stagedFile.rename(output.path);
  } finally {
    await staging.delete(recursive: true);
  }
  stdout.writeln(output.path);
}

bool _isAssetPath(String path) =>
    !_unsafePathChars.hasMatch(path) &&
    path
        .split('/')
        .every((part) => part.isNotEmpty && part != '.' && part != '..') &&
    utf8.encode(path).length <= 0xffff - 'assets/'.length;

Future<Map<String, dynamic>> _readJsonObject(File file) async {
  final bytes = await _readResourceFile(file, _maxJsonBytes);
  Object? value;
  try {
    value = jsonDecode(utf8.decode(bytes));
  } on FormatException {
    throw FormatException('${file.path} 须为 UTF-8 JSON 对象');
  }
  if (value is! Map<String, dynamic>) {
    throw FormatException('${file.path} 须为 JSON 对象');
  }
  return value;
}

Future<Uint8List> _readResourceFile(File file, int limit) async {
  final input = await file.open();
  try {
    final length = await input.length();
    if (length > limit) throw FormatException('文件超过大小上限：${file.path}');
    final bytes = await input.read(length + 1);
    if (bytes.length != length) {
      throw FormatException('打包期间文件大小已变化：${file.path}');
    }
    return bytes;
  } finally {
    await input.close();
  }
}

void _usage() {
  stderr.writeln(
    '用法：dart run tool/pack_resources.dart [资源插件目录] [输出文件] [素材目录]',
  );
  exitCode = 64;
}

const _dosTime = 0;
const _dosDate = 0x21; // 1980-01-01
const _modifiedSeconds = 315532800; // 1980-01-01T00:00:00Z

int _u16(Uint8List data, int offset) => data[offset] | data[offset + 1] << 8;

int _u32(Uint8List data, int offset) =>
    data[offset] |
    data[offset + 1] << 8 |
    data[offset + 2] << 16 |
    data[offset + 3] << 24;

void _w16(Uint8List data, int offset, int value) {
  data[offset] = value & 0xff;
  data[offset + 1] = value >> 8 & 0xff;
}

void _w32(Uint8List data, int offset, int value) {
  data[offset] = value & 0xff;
  data[offset + 1] = value >> 8 & 0xff;
  data[offset + 2] = value >> 16 & 0xff;
  data[offset + 3] = value >> 24 & 0xff;
}

/// 把 ZIP 的 DOS 时间、UT 扩展时间和条目修改时间改写为固定值。
Uint8List _normalizeTimestamps(Uint8List source) {
  final data = Uint8List.fromList(source);
  var eocd = data.length - 22;
  while (eocd >= 0 && _u32(data, eocd) != 0x06054b50) {
    eocd -= 1;
  }
  if (eocd < 0) throw const FormatException('ZIP 结束记录无效');
  final count = _u16(data, eocd + 10);
  var position = _u32(data, eocd + 16);
  for (var i = 0; i < count; i += 1) {
    if (_u32(data, position) != 0x02014b50) {
      throw const FormatException('ZIP 中央目录无效');
    }
    final nameLength = _u16(data, position + 28);
    final extraLength = _u16(data, position + 30);
    final commentLength = _u16(data, position + 32);
    final localOffset = _u32(data, position + 42);
    if (_u32(data, localOffset) != 0x04034b50) {
      throw const FormatException('ZIP 条目头无效');
    }
    _w16(data, localOffset + 10, _dosTime);
    _w16(data, localOffset + 12, _dosDate);
    _w16(data, position + 12, _dosTime);
    _w16(data, position + 14, _dosDate);
    // UT 扩展字段：0x5455，flags=0x01 时后跟 4 字节 Unix 时间。
    var extra = position + 46 + nameLength;
    final extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      final id = _u16(data, extra);
      final size = _u16(data, extra + 2);
      if (id == 0x5455 && size >= 5 && data[extra + 4] & 1 != 0) {
        _w32(data, extra + 5, _modifiedSeconds);
      }
      extra += 4 + size;
    }
    position += 46 + nameLength + extraLength + commentLength;
  }
  return data;
}
