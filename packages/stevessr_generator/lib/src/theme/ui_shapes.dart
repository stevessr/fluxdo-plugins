import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

/// 圆角形状 token：调用方写设计值，按当前主题的形状风格换算。
///
/// 宿主通过 [ThemeData.extensions] 注入；未注入时使用 [UiShapes.standard]
/// 的恒等换算，外观与不带形状 token 时一致。
@immutable
class UiShapes extends ThemeExtension<UiShapes> {
  const UiShapes({this.scale = 1.0, this.max});

  /// 恒等换算（默认圆角）。
  static const UiShapes standard = UiShapes();

  /// 视为胶囊 / 圆形的设计值下限。
  static const double fullThreshold = 100;

  /// 普通圆角的缩放系数。
  final double scale;

  /// 圆角上限（含胶囊），null 表示不封顶。
  final double? max;

  /// 设计值 [design] 换算后的圆角半径。
  double resolve(double design) {
    if (design >= fullThreshold) return max ?? design;
    final scaled = design * scale;
    final limit = max;
    return limit == null ? scaled : math.min(scaled, limit);
  }

  Radius radius(double design) => Radius.circular(resolve(design));

  BorderRadius borderRadius(double design) =>
      BorderRadius.circular(resolve(design));

  @override
  UiShapes copyWith({double? scale, double? max}) =>
      UiShapes(scale: scale ?? this.scale, max: max ?? this.max);

  @override
  UiShapes lerp(covariant UiShapes? other, double t) {
    if (other == null) return this;
    final a = max;
    final b = other.max;
    return UiShapes(
      scale: scale + (other.scale - scale) * t,
      max: a == null || b == null ? (t < 0.5 ? a : b) : a + (b - a) * t,
    );
  }

  @override
  bool operator ==(Object other) =>
      other is UiShapes && other.scale == scale && other.max == max;

  @override
  int get hashCode => Object.hash(scale, max);
}

extension UiShapesContext on BuildContext {
  /// 当前主题的形状风格；未注入时为 [UiShapes.standard]。
  UiShapes get shapes =>
      Theme.of(this).extension<UiShapes>() ?? UiShapes.standard;
}
