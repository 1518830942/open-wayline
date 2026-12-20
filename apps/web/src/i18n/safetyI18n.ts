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

  if (issue.code === 'BUILDING_COLLISION_RISK') {
    return {
      domainLabel,
      title: `${wpText}与三维建筑结构碰撞风险`,
      message: '航点或航段穿入目标建筑三维包络内部且低于建筑顶高，请增大安全退距或抬升越顶高度。',
    };
  }
  if (issue.code === 'WAYPOINT_OUTSIDE_DEM') {
    return {
      domainLabel,
      title: `${wpText}超出已加载 DEM 地形覆盖范围`,
      message: '部分或全部航点落在当前 GeoTIFF DEM 边界之外，可能导致仿地高程断崖跌落，请加载完整覆盖测区的 DEM。',
    };
  }
  if (issue.code === 'AGL_MISSING_DEM') {
    return {
      domainLabel,
      title: '相对地面模式尚未加载 DEM 地形文件',
      message: '当前未加载 GeoTIFF DEM，相对地面高度暂按平坦地面估算，建议导入测区 DEM 以启用精确三维仿地。',
    };
  }
  if (issue.code === 'UNSUPPORTED_REALTIME_FOLLOW') {
    return {
      domainLabel,
      title: '当前机型不支持实时仿地传感器模式',
      message: '所选机型硬件不支持实时仿地，导出 KMZ 时将自动回退为 DEM 烘焙高度或相对起飞点高度。',
    };
  }
  if (issue.code === 'AIRCRAFT_TEMPLATE_LIMITED') {
    return {
      domainLabel,
      title: '当前机型模板兼容性提示',
      message: '所选机型在司空/遥控器上对该模板原生支持受限，建议确认固件版本或切换为通用航点航线。',
    };
  }
  if (issue.code === 'TRANSIT_CROSSES_NFZ') {
    const zoneMatch = issue.title.match(/:\s*(.+)$/) ?? issue.message.match(/"([^"]+)"/);
    const zoneName = zoneMatch?.[1] ?? '禁飞区';
    return {
      domainLabel,
      title: `起飞进场或返航航段穿越禁飞区：${zoneName}`,
      message: `起飞点往返航线首尾点之间的直线进场/返航路径穿过禁飞区「${zoneName}」，请调整起飞点位置或增设绕飞航点。`,
    };
  }
  if (issue.code === 'WAYLINE_MULTI_FOLDER_CHUNKED') {
    return {
      domainLabel,
      title: '单条航线超过 1000 航点上限（自动分架次导出）',
      message: `当前航线共 ${actual} 个航点，超出大疆飞控单条航线 1000 点上限，导出 KMZ 时将自动拆分为多段连续执行航线。`,
    };
  }
  if (issue.code === 'SHUTTER_INTERVAL_EXCEEDED') {
    return {
      domainLabel,
      title: `拍照触发间隔过快（${actual}s < 相机最快 ${limit}s）`,
      message: `当前航速与航向重叠率要求每 ${actual} 秒拍一张，快于相机最短快门间隔 ${limit} 秒，请适当降低飞行速度。`,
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
