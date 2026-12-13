import type {
  DjiComplianceIssue,
  DjiComplianceRuleId,
  SafetyDomain,
  SafetyIssue,
} from '@open-wayline/core';
import type { Locale } from './index';

export interface LocalizedSafetyIssue {
  domainLabel: string;
  title: string;
  message: string;
}

export interface LocalizedDjiComplianceIssue {
  ruleLabel: string;
  locationLabel: string;
  message: string;
}

const ZH_DJI_RULE_LABELS: Record<DjiComplianceRuleId, string> = {
  ARCHIVE_XML_NAMESPACE: '归档与 XML 命名空间',
  DRONE_PAYLOAD_PAIRING: '机型与负载枚举配对',
  MISSION_CONFIG_BOUNDS: '任务全局参数边界',
  CONTIGUOUS_WAYPOINT_INDEX: '航点序号连续性',
  MIN_WAYPOINT_SPACING: '最小航点间距 (≥0.6m)',
  WAYPOINT_SPEED_BOUNDS: '航点速度范围',
  FIRST_LAST_STOP_TURN: '首尾航点停顿转弯',
  TURN_DAMPING_INVARIANT: '转弯提前距离约束',
  TOWARD_POI_VALID: '兴趣点朝向坐标',
  EXECUTE_HEIGHT_MODE: '执行高度基准',
  CONTIGUOUS_ACTION_GROUP_ID: '动作组 ID 连续性',
  ACTION_GROUP_INDEX_BOUNDS: '动作组索引边界',
  CONTINUOUS_TRIGGER_PARAM: '连续拍照触发参数',
  BETWEEN_POINTS_SPAN: '航段渐变动作跨度',
  GIMBAL_ANGLE_BOUNDS: '云台角度硬件限位',
  ZOOM_FOCAL_LENGTH_BOUNDS: '变焦焦距物理范围',
  ORIENTED_SHOOT_MD5: '定向拍照参考图 MD5',
  FINITE_NUMERIC_VALUES: '数值有限性检查',
  STRICT_TEMPLATE_SCHEMA: '严格官方模板规范',
};

const EN_DJI_RULE_LABELS: Record<DjiComplianceRuleId, string> = {
  ARCHIVE_XML_NAMESPACE: 'Archive & XML Namespace',
  DRONE_PAYLOAD_PAIRING: 'Drone / Payload Pairing',
  MISSION_CONFIG_BOUNDS: 'Mission Config Bounds',
  CONTIGUOUS_WAYPOINT_INDEX: 'Contiguous Waypoint Index',
  MIN_WAYPOINT_SPACING: 'Min Waypoint Spacing',
  WAYPOINT_SPEED_BOUNDS: 'Waypoint Speed Bounds',
  FIRST_LAST_STOP_TURN: 'First / Last Stop Turn',
  TURN_DAMPING_INVARIANT: 'Turn Damping Invariant',
  TOWARD_POI_VALID: 'Toward POI Coordinates',
  EXECUTE_HEIGHT_MODE: 'Execute Height Mode',
  CONTIGUOUS_ACTION_GROUP_ID: 'Contiguous Action Group ID',
  ACTION_GROUP_INDEX_BOUNDS: 'Action Group Index Bounds',
  CONTINUOUS_TRIGGER_PARAM: 'Continuous Trigger Param',
  BETWEEN_POINTS_SPAN: 'Between-Points Action Span',
  GIMBAL_ANGLE_BOUNDS: 'Gimbal Angle Bounds',
  ZOOM_FOCAL_LENGTH_BOUNDS: 'Zoom Focal Length Bounds',
  ORIENTED_SHOOT_MD5: 'Oriented Shoot MD5',
  FINITE_NUMERIC_VALUES: 'Finite Numeric Values',
  STRICT_TEMPLATE_SCHEMA: 'Strict Template Schema',
};

export function localizeDjiComplianceIssue(
  issue: DjiComplianceIssue,
  loc: Locale,
): LocalizedDjiComplianceIssue {
  const fileTag = issue.file ?? 'waylines.wpml';
  const wpTag =
    typeof issue.waypointIndex === 'number'
      ? loc === 'zh'
        ? ` · 航点 #${issue.waypointIndex + 1}`
        : ` · WP #${issue.waypointIndex + 1}`
      : '';
  const locationLabel = `${fileTag}${wpTag}`;

  if (loc === 'en') {
    return {
      ruleLabel: EN_DJI_RULE_LABELS[issue.ruleId] ?? issue.ruleId,
      locationLabel,
      message: issue.message,
    };
  }

  const ruleLabel = ZH_DJI_RULE_LABELS[issue.ruleId] ?? issue.ruleId;
  const actual = issue.actualValue !== undefined ? String(issue.actualValue) : '';

  switch (issue.ruleId) {
    case 'DRONE_PAYLOAD_PAIRING':
      return {
        ruleLabel,
        locationLabel,
        message: `当前机型/负载枚举（${actual || '0/0/0'}）不在大疆官方硬件配对列表中，请选择已验证的大疆机型以供 Pilot 2 / 机场执行。`,
      };
    case 'ORIENTED_SHOOT_MD5':
      return {
        ruleLabel,
        locationLabel,
        message: '检测到占位 MD5 定向拍照动作（orientedShoot），建议关闭或替换为通用偏航 + 云台 + 拍照动作以确保真机兼容。',
      };
    case 'STRICT_TEMPLATE_SCHEMA':
      return {
        ruleLabel,
        locationLabel,
        message: '严格大疆模式下 template.kml 不应包含 ExtendedData 或非标准 templateType。',
      };
    case 'MIN_WAYPOINT_SPACING':
      return {
        ruleLabel,
        locationLabel,
        message: `相邻航点间距（${actual}m）小于大疆飞控最小要求 0.5m。`,
      };
    case 'WAYPOINT_SPEED_BOUNDS':
      return {
        ruleLabel,
        locationLabel,
        message: `航点飞行速度（${actual} m/s）超出 WPML 1.0.6 允许范围。`,
      };
    case 'GIMBAL_ANGLE_BOUNDS':
      return {
        ruleLabel,
        locationLabel,
        message: `云台角度（${actual}°）超出当前负载物理限位。`,
      };
    case 'ZOOM_FOCAL_LENGTH_BOUNDS':
      return {
        ruleLabel,
        locationLabel,
        message: `相机焦距（${actual}mm）超出当前镜头物理变焦范围。`,
      };
    case 'TURN_DAMPING_INVARIANT':
      return {
        ruleLabel,
        locationLabel,
        message: '航点转弯提前距离不符合相邻航段长度约束。',
      };
    case 'FIRST_LAST_STOP_TURN':
      return {
        ruleLabel,
        locationLabel,
        message: '首尾航点必须使用定点停顿转弯且转弯半径为 0。',
      };
    case 'CONTIGUOUS_WAYPOINT_INDEX':
      return {
        ruleLabel,
        locationLabel,
        message:
          actual === '0' ||
          actual.toLowerCase().includes('empty') ||
          issue.message.toLowerCase().includes('zero waypoint')
            ? '航线目录包含 0 个有效航点（<Placemark>），无法生成可执行航线。'
            : actual === '1' || issue.message.toLowerCase().includes('only 1 waypoint')
              ? '航线目录仅包含 1 个有效航点（<Placemark>），大疆飞控要求每条可执行航线至少包含 2 个间距 ≥ 0.6m 的航点。'
              : `航点序号 wpml:index 必须从 0 开始连续递增${actual ? `（当前值：${actual}）` : ''}。`,
      };
    default:
      return {
        ruleLabel,
        locationLabel,
        message: `${ruleLabel}校验未通过${actual ? `（当前值：${actual}）` : ''}。`,
      };
  }
}

const ZH_DOMAIN_LABELS: Record<SafetyDomain, string> = {
  ALTITUDE_LIMIT: '限高校验',
  TERRAIN_CLEARANCE: '地形净空',
  SHUTTER_MOTION_BLUR: '运动模糊',
  GIMBAL_LIMIT: '云台限位',
  NFZ_CONFLICT: '禁飞区冲突',
  BATTERY_ENDURANCE: '续航校验',
};

const EN_DOMAIN_LABELS: Record<SafetyDomain, string> = {
  ALTITUDE_LIMIT: 'Altitude Limit',
  TERRAIN_CLEARANCE: 'Terrain Clearance',
  SHUTTER_MOTION_BLUR: 'Motion Blur',
  GIMBAL_LIMIT: 'Gimbal Limit',
  NFZ_CONFLICT: 'NFZ Conflict',
  BATTERY_ENDURANCE: 'Battery Endurance',
};

function fmtNum(val: number | undefined, digits = 1): string {
  if (val === undefined || !Number.isFinite(val)) return '--';
  return val.toFixed(digits);
}

/**
 * Formats core SafetyIssue diagnostics cleanly in both English and Chinese
 * so zero untranslated English diagnostic titles/messages leak in 中文 mode.
 */
export function localizeSafetyIssue(
  issue: SafetyIssue,
  loc: Locale,
): LocalizedSafetyIssue {
  if (loc === 'en') {
    return {
      domainLabel: EN_DOMAIN_LABELS[issue.domain] ?? issue.domain,
      title: issue.title,
      message: issue.message,
    };
  }

  const domainLabel = ZH_DOMAIN_LABELS[issue.domain] ?? issue.domain;
  const wpText =
    typeof issue.waypointIndex === 'number' ? `航点 #${issue.waypointIndex + 1}` : '当前航线';
  const actual = fmtNum(issue.actualValue);
  const limit = fmtNum(issue.limitValue);
  const unit = issue.unit ?? '';

  if (
    issue.code === 'EMPTY_WAYLINE' ||
    issue.code.toUpperCase().includes('EMPTY') ||
    issue.code.toUpperCase().includes('ZERO_WAYPOINT')
  ) {
    return {
      domainLabel,
      title: '空航线（0 个航点，禁止导出/起飞）',
      message: '当前任务包含 0 个有效航点，请先在三维场景中添加航点或绘制有效作业区域。',
    };
  }

  if (issue.code === 'INSUFFICIENT_WAYPOINTS') {
    return {
      domainLabel,
      title: '有效航点不足（至少需 2 个间距 ≥ 0.6m 的航点）',
      message:
        '大疆飞控与机场要求航线至少包含 2 个间距不小于 0.6 米的有效航点，请补充或拉开航点距离后再导出。',
    };
  }

  switch (issue.domain) {
    case 'ALTITUDE_LIMIT':
      return {
        domainLabel,
        title: `${wpText}超过安全限高`,
        message: `${wpText}高度 ${actual}${unit || 'm'} 超过允许上限 ${limit}${unit || 'm'}。`,
      };
    case 'TERRAIN_CLEARANCE':
      return {
        domainLabel,
        title:
          issue.severity === 'error'
            ? `${wpText}地形净空不足（碰撞风险）`
            : `${wpText}离地高度偏低警告`,
        message: `${wpText}最小离地净空仅 ${actual}${unit || 'm'}，低于安全阈值 ${limit}${unit || 'm'}。`,
      };
    case 'SHUTTER_MOTION_BLUR':
      return {
        domainLabel,
        title: `运动模糊风险（${actual} 像素）`,
        message: `当前巡航速度下像移约 ${actual} 像素，建议降低飞行速度或提高快门速度（阈值 ≤ ${limit} 像素）。`,
      };
    case 'GIMBAL_LIMIT':
      return {
        domainLabel,
        title: `${wpText}云台俯仰角超限`,
        message: `${wpText}云台设定角 ${actual}° 超出当前负载硬件限位范围（限制 ${limit}°）。`,
      };
    case 'NFZ_CONFLICT': {
      const zoneMatch = issue.title.match(/:\s*(.+)$/) ?? issue.message.match(/"([^"]+)"/);
      const zoneName = zoneMatch?.[1] ?? '禁飞区';
      const isLeg = issue.code.toLowerCase().includes('leg') || issue.title.toLowerCase().includes('leg');
      return {
        domainLabel,
        title: isLeg ? `航段穿越禁飞区：${zoneName}` : `${wpText}落入禁飞区：${zoneName}`,
        message: isLeg
          ? `从 ${wpText} 出发的航段与禁飞区「${zoneName}」空间冲突，请调整航线绕飞。`
          : `${wpText}位于禁飞区「${zoneName}」范围内，禁止起飞执行。`,
      };
    }
    case 'BATTERY_ENDURANCE':
      return {
        domainLabel,
        title: `单块电池续航不足（需多架次续飞）`,
        message: `预计耗电约 ${actual}%（单块可用上限 ${limit}%），建议按断点分段换电续飞。`,
      };
    default:
      return { domainLabel, title: issue.title, message: issue.message };
  }
}
