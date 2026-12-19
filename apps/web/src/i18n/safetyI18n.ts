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

const DJI_RULE_LABELS: Record<DjiComplianceRuleId, readonly [en: string, zh: string]> = {
  ARCHIVE_XML_NAMESPACE: ['Archive & XML Namespace', '归档与 XML 命名空间'],
  DRONE_PAYLOAD_PAIRING: ['Drone / Payload Pairing', '机型与负载枚举配对'],
  MISSION_CONFIG_BOUNDS: ['Mission Config Bounds', '任务全局参数边界'],
  CONTIGUOUS_WAYPOINT_INDEX: ['Contiguous Waypoint Index', '航点序号连续性'],
  MIN_WAYPOINT_SPACING: ['Min Waypoint Spacing', '最小航点间距 (≥0.6m)'],
  WAYPOINT_SPEED_BOUNDS: ['Waypoint Speed Bounds', '航点速度范围'],
  FIRST_LAST_STOP_TURN: ['First / Last Stop Turn', '首尾航点停顿转弯'],
  TURN_DAMPING_INVARIANT: ['Turn Damping Invariant', '转弯提前距离约束'],
  TOWARD_POI_VALID: ['Toward POI Coordinates', '兴趣点朝向坐标'],
  EXECUTE_HEIGHT_MODE: ['Execute Height Mode', '执行高度基准'],
  CONTIGUOUS_ACTION_GROUP_ID: ['Contiguous Action Group ID', '动作组 ID 连续性'],
  ACTION_GROUP_INDEX_BOUNDS: ['Action Group Index Bounds', '动作组索引边界'],
  CONTINUOUS_TRIGGER_PARAM: ['Continuous Trigger Param', '连续拍照触发参数'],
  BETWEEN_POINTS_SPAN: ['Between-Points Action Span', '航段渐变动作跨度'],
  GIMBAL_ANGLE_BOUNDS: ['Gimbal Angle Bounds', '云台角度硬件限位'],
  ZOOM_FOCAL_LENGTH_BOUNDS: ['Zoom Focal Length Bounds', '变焦焦距物理范围'],
  ORIENTED_SHOOT_MD5: ['Oriented Shoot MD5', '定向拍照参考图 MD5'],
  FINITE_NUMERIC_VALUES: ['Finite Numeric Values', '数值有限性检查'],
  STRICT_TEMPLATE_SCHEMA: ['Strict Template Schema', '严格官方模板规范'],
};

const ZH_DJI_MESSAGES: Partial<Record<DjiComplianceRuleId, (actual: string, msg: string) => string>> = {
  DRONE_PAYLOAD_PAIRING: (a) => `当前机型/负载枚举（${a || '0/0/0'}）不在大疆官方硬件配对列表中，请选择已验证的大疆机型以供 Pilot 2 / 机场执行。`,
  ORIENTED_SHOOT_MD5: () => '检测到占位 MD5 定向拍照动作（orientedShoot），建议关闭或替换为通用偏航 + 云台 + 拍照动作以确保真机兼容。',
  STRICT_TEMPLATE_SCHEMA: () => '严格大疆模式下 template.kml 不应包含 ExtendedData 或非标准 templateType。',
  MIN_WAYPOINT_SPACING: (a) => `相邻航点间距（${a}m）小于大疆飞控最小要求 0.5m。`,
  WAYPOINT_SPEED_BOUNDS: (a) => `航点飞行速度（${a} m/s）超出 WPML 1.0.6 允许范围。`,
  GIMBAL_ANGLE_BOUNDS: (a) => `云台角度（${a}°）超出当前负载物理限位。`,
  ZOOM_FOCAL_LENGTH_BOUNDS: (a) => `相机焦距（${a}mm）超出当前镜头物理变焦范围。`,
  TURN_DAMPING_INVARIANT: () => '航点转弯提前距离不符合相邻航段长度约束。',
  FIRST_LAST_STOP_TURN: () => '首尾航点必须使用定点停顿转弯且转弯半径为 0。',
  CONTIGUOUS_WAYPOINT_INDEX: (a, msg) => {
    const low = msg.toLowerCase();
    if (a === '0' || a.toLowerCase().includes('empty') || low.includes('zero waypoint')) {
      return '航线目录包含 0 个有效航点（<Placemark>），无法生成可执行航线。';
    }
    if (a === '1' || low.includes('only 1 waypoint')) {
      return '航线目录仅包含 1 个有效航点（<Placemark>），大疆飞控要求每条可执行航线至少包含 2 个间距 ≥ 0.6m 的航点。';
    }
    return `航点序号 wpml:index 必须从 0 开始连续递增${a ? `（当前值：${a}）` : ''}。`;
  },
};

export function localizeDjiComplianceIssue(
  issue: DjiComplianceIssue,
  loc: Locale,
): LocalizedDjiComplianceIssue {
  const wpTag =
    typeof issue.waypointIndex === 'number'
      ? `${loc === 'zh' ? ' · 航点 #' : ' · WP #'}${issue.waypointIndex + 1}`
      : '';
  const locationLabel = `${issue.file ?? 'waylines.wpml'}${wpTag}`;
  const pair = DJI_RULE_LABELS[issue.ruleId];
  const ruleLabel = (loc === 'zh' ? pair?.[1] : pair?.[0]) ?? issue.ruleId;
  if (loc === 'en') return { ruleLabel, locationLabel, message: issue.message };

  const actual = issue.actualValue !== undefined ? String(issue.actualValue) : '';
  const fmt = ZH_DJI_MESSAGES[issue.ruleId];
  const message = fmt ? fmt(actual, issue.message) : `${ruleLabel}校验未通过${actual ? `（当前值：${actual}）` : ''}。`;
  return { ruleLabel, locationLabel, message };
}

const DOMAIN_LABELS: Record<SafetyDomain, readonly [en: string, zh: string]> = {
  ALTITUDE_LIMIT: ['Altitude Limit', '限高校验'],
  TERRAIN_CLEARANCE: ['Terrain Clearance', '地形净空'],
  SHUTTER_MOTION_BLUR: ['Motion Blur', '运动模糊'],
  GIMBAL_LIMIT: ['Gimbal Limit', '云台限位'],
  NFZ_CONFLICT: ['NFZ Conflict', '禁飞区冲突'],
  BATTERY_ENDURANCE: ['Battery Endurance', '续航校验'],
};

interface SafetyCtx {
  wp: string;
  actual: string;
  limit: string;
  unit: string;
  issue: SafetyIssue;
}

const ZH_SAFETY_FORMATS: Record<SafetyDomain, (c: SafetyCtx) => { title: string; message: string }> = {
  ALTITUDE_LIMIT: ({ wp, actual, limit, unit }) => ({
    title: `${wp}超过安全限高`,
    message: `${wp}高度 ${actual}${unit || 'm'} 超过允许上限 ${limit}${unit || 'm'}。`,
  }),
  TERRAIN_CLEARANCE: ({ wp, actual, limit, unit, issue }) => ({
    title: issue.severity === 'error' ? `${wp}地形净空不足（碰撞风险）` : `${wp}离地高度偏低警告`,
    message: `${wp}最小离地净空仅 ${actual}${unit || 'm'}，低于安全阈值 ${limit}${unit || 'm'}。`,
  }),
  SHUTTER_MOTION_BLUR: ({ actual, limit }) => ({
    title: `运动模糊风险（${actual} 像素）`,
    message: `当前巡航速度下像移约 ${actual} 像素，建议降低飞行速度或提高快门速度（阈值 ≤ ${limit} 像素）。`,
  }),
  GIMBAL_LIMIT: ({ wp, actual, limit }) => ({
    title: `${wp}云台俯仰角超限`,
    message: `${wp}云台设定角 ${actual}° 超出当前负载硬件限位范围（限制 ${limit}°）。`,
  }),
  NFZ_CONFLICT: ({ wp, issue }) => {
    const zone = (issue.title.match(/:\s*(.+)$/) ?? issue.message.match(/"([^"]+)"/))?.[1] ?? '禁飞区';
    const isLeg = issue.code.toLowerCase().includes('leg') || issue.title.toLowerCase().includes('leg');
    return {
      title: isLeg ? `航段穿越禁飞区：${zone}` : `${wp}落入禁飞区：${zone}`,
      message: isLeg
        ? `从 ${wp} 出发的航段与禁飞区「${zone}」空间冲突，请调整航线绕飞。`
        : `${wp}位于禁飞区「${zone}」范围内，禁止起飞执行。`,
    };
  },
  BATTERY_ENDURANCE: ({ actual, limit }) => ({
    title: '单块电池续航不足（需多架次续飞）',
    message: `预计耗电约 ${actual}%（单块可用上限 ${limit}%），建议按断点分段换电续飞。`,
  }),
};

const fmtNum = (val: number | undefined): string =>
  val !== undefined && Number.isFinite(val) ? val.toFixed(1) : '--';

export function localizeSafetyIssue(issue: SafetyIssue, loc: Locale): LocalizedSafetyIssue {
  const pair = DOMAIN_LABELS[issue.domain];
  const domainLabel = (loc === 'zh' ? pair?.[1] : pair?.[0]) ?? issue.domain;
  if (loc === 'en') return { domainLabel, title: issue.title, message: issue.message };

  const codeUp = issue.code.toUpperCase();
  if (codeUp === 'EMPTY_WAYLINE' || codeUp.includes('EMPTY') || codeUp.includes('ZERO_WAYPOINT')) {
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
      message: '大疆飞控与机场要求航线至少包含 2 个间距不小于 0.6 米的有效航点，请补充或拉开航点距离后再导出。',
    };
  }

  const fmt = ZH_SAFETY_FORMATS[issue.domain];
  if (!fmt) return { domainLabel, title: issue.title, message: issue.message };
  return {
    domainLabel,
    ...fmt({
      wp: typeof issue.waypointIndex === 'number' ? `航点 #${issue.waypointIndex + 1}` : '当前航线',
      actual: fmtNum(issue.actualValue),
      limit: fmtNum(issue.limitValue),
      unit: issue.unit ?? '',
      issue,
    }),
  };
}
