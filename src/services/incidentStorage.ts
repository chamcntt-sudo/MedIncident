/**
 * Central Database & Real-Time Synchronization Service
 * Firestore là nguồn dữ liệu trung tâm; LocalStorage chỉ là bộ nhớ đệm trên thiết bị.
 */

import {
  IncidentReport,
  NotificationItem,
  UserRole,
  IncidentStatus,
  HospitalDepartment,
  HospitalInfo,
  QualityAssessmentState,
  AuditLogEntry,
} from '../types/incident';
import {
  HOSPITAL_DEPARTMENTS,
  DEFAULT_HOSPITAL_INFO,
  DEFAULT_QUALITY_ASSESSMENT,
} from '../data/mockHospitalData';
import { getFirebaseIdToken } from './firebaseAuth';

const STORAGE_KEY = 'med_incident_records_v4_live';
const NOTIFICATIONS_KEY = 'med_incident_notifications_v4_live';
const GOOGLE_FORM_CONFIG_KEY = 'med_incident_gf_config_v4_live';
const HOSPITAL_INFO_KEY = 'med_incident_hospital_info_v4_live';
const DEPARTMENTS_KEY = 'med_incident_departments_v4_live';
const MY_SUBMITTED_IDS_KEY = 'med_incident_my_submitted_ids_v4_live';
const QUALITY_ASSESSMENT_KEY = 'med_incident_quality_assessment_v4_live';

const LEGACY_DEMO_INCIDENT_IDS = new Set([
  'SCI-2026-0038',
  'SCI-2026-0039',
  'SCI-2026-0040',
  'SCI-2026-0041',
  'SCI-2026-0042',
  'SCI-2026-0043',
]);

export interface StorageGoogleFormConfig {
  formId: string;
  formUrl: string;
  lastSyncedAt?: string;
  syncCount: number;
  autoSyncEnabled?: boolean;
}

export interface RealtimeSyncEvent {
  type: string;
  incidentId?: string;
  incidentTitle?: string;
  department?: string;
  timestamp: string;
}

const broadcastChannel =
  typeof window !== 'undefined' && 'BroadcastChannel' in window
    ? new BroadcastChannel('med_incident_realtime_v2')
    : null;

const notifyLocalListeners = (event: RealtimeSyncEvent) => {
  try {
    broadcastChannel?.postMessage(event);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('med-incident-sync', { detail: event }));
    }
  } catch {
    // Không ảnh hưởng thao tác lưu dữ liệu chính.
  }
};

const isBrowser = typeof window !== 'undefined' && typeof localStorage !== 'undefined';

const getDefaultFormConfig = (): StorageGoogleFormConfig => ({
  formId: '1FAIpQLSeDUZJEuDw6oQeqxkHe5Yz34_P1pv4oef21u59rtKmkSwppXA',
  formUrl:
    'https://docs.google.com/forms/d/e/1FAIpQLSeDUZJEuDw6oQeqxkHe5Yz34_P1pv4oef21u59rtKmkSwppXA/viewform?usp=header',
  syncCount: 0,
  autoSyncEnabled: true,
});

const getTokenHeaders = async (): Promise<Record<string, string>> => {
  const token = await getFirebaseIdToken();
  if (!token) throw new Error('Bạn cần đăng nhập để thực hiện thao tác này.');
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
};

const pushStateToServer = async (partialState: Record<string, unknown>): Promise<void> => {
  if (!Object.keys(partialState).length) return;
  try {
    const headers = await getTokenHeaders();
    const response = await fetch('/api/state', {
      method: 'POST',
      headers,
      body: JSON.stringify(partialState),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.success !== true) {
      throw new Error(data?.error || `HTTP ${response.status}`);
    }
  } catch (error) {
    console.error('Không thể đồng bộ cấu hình lên Firestore:', error);
  }
};

const pushIncidentToServer = async (
  incident: IncidentReport,
  notification?: NotificationItem
): Promise<void> => {
  let token: string | null = null;
  try {
    token = await getFirebaseIdToken();
  } catch {
    token = null;
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch('/api/incidents', {
    method: 'POST',
    headers,
    body: JSON.stringify({ incident, notification }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.success !== true) {
    throw new Error(data?.error || `Không lưu được sự cố lên máy chủ (HTTP ${response.status}).`);
  }
};

const pushIncidentInBackground = (incident: IncidentReport, notification?: NotificationItem) => {
  void pushIncidentToServer(incident, notification).catch((error) => {
    console.error('Lỗi đồng bộ sự cố lên Firestore:', error);
  });
};

export const sortIncidentsNewestFirst = (incidents: IncidentReport[]): IncidentReport[] =>
  [...incidents].sort((a, b) => {
    const timeA = new Date(a.createdAt || a.incidentTime || 0).getTime();
    const timeB = new Date(b.createdAt || b.incidentTime || 0).getTime();
    return timeB - timeA;
  });

export const getMySubmittedIncidentIds = (): string[] => {
  if (!isBrowser) return [];
  try {
    const raw = localStorage.getItem(MY_SUBMITTED_IDS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
};

export const addMySubmittedIncidentId = (id: string): void => {
  if (!isBrowser) return;
  try {
    const current = getMySubmittedIncidentIds();
    if (!current.includes(id)) {
      localStorage.setItem(MY_SUBMITTED_IDS_KEY, JSON.stringify([id, ...current]));
    }
  } catch {
    // ignore
  }
};

export const getHospitalInfo = (): HospitalInfo => {
  if (!isBrowser) return DEFAULT_HOSPITAL_INFO;
  try {
    const raw = localStorage.getItem(HOSPITAL_INFO_KEY);
    if (!raw) {
      localStorage.setItem(HOSPITAL_INFO_KEY, JSON.stringify(DEFAULT_HOSPITAL_INFO));
      return DEFAULT_HOSPITAL_INFO;
    }
    return { ...DEFAULT_HOSPITAL_INFO, ...JSON.parse(raw) };
  } catch (error) {
    console.error('Lỗi đọc thông tin bệnh viện:', error);
    return DEFAULT_HOSPITAL_INFO;
  }
};

export const saveHospitalInfo = (info: HospitalInfo, skipServerPush = false): void => {
  try {
    if (isBrowser) localStorage.setItem(HOSPITAL_INFO_KEY, JSON.stringify(info));
    if (!skipServerPush) {
      notifyLocalListeners({ type: 'HOSPITAL_INFO_UPDATED', timestamp: new Date().toISOString() });
      void pushStateToServer({ hospitalInfo: info });
    }
  } catch (error) {
    console.error('Lỗi lưu thông tin bệnh viện:', error);
  }
};

export const getStoredQualityAssessment = (): QualityAssessmentState => {
  if (!isBrowser) return DEFAULT_QUALITY_ASSESSMENT;
  try {
    const raw = localStorage.getItem(QUALITY_ASSESSMENT_KEY);
    if (!raw) {
      localStorage.setItem(QUALITY_ASSESSMENT_KEY, JSON.stringify(DEFAULT_QUALITY_ASSESSMENT));
      return DEFAULT_QUALITY_ASSESSMENT;
    }
    return { ...DEFAULT_QUALITY_ASSESSMENT, ...JSON.parse(raw) };
  } catch (error) {
    console.error('Lỗi đọc bảng tự đánh giá chất lượng:', error);
    return DEFAULT_QUALITY_ASSESSMENT;
  }
};

export const saveQualityAssessment = (
  assessment: QualityAssessmentState,
  skipServerPush = false
): void => {
  try {
    if (isBrowser) localStorage.setItem(QUALITY_ASSESSMENT_KEY, JSON.stringify(assessment));
    if (!skipServerPush) {
      notifyLocalListeners({ type: 'QUALITY_ASSESSMENT_UPDATED', timestamp: new Date().toISOString() });
      void pushStateToServer({ qualityAssessment: assessment });
    }
  } catch (error) {
    console.error('Lỗi lưu bảng tự đánh giá chất lượng:', error);
  }
};

export const buildShareUrlWithHospitalInfo = (
  baseUrl: string,
  targetMode: 'ALL' | 'STAFF' | 'PATIENT',
  deptObj: HospitalDepartment | undefined,
  _hospitalInfo: HospitalInfo
): string => {
  try {
    const url = new URL(baseUrl);
    url.searchParams.set('action', 'report');
    if (targetMode !== 'ALL') {
      url.searchParams.set('role', targetMode);
      if (deptObj?.code) url.searchParams.set('dept', deptObj.code);
    }
    return url.toString();
  } catch {
    return baseUrl;
  }
};

export const syncHospitalInfoFromUrlParams = (search: string): HospitalInfo => {
  const current = getHospitalInfo();
  try {
    const params = new URLSearchParams(search);
    const updated: HospitalInfo = { ...current };
    const fields: Array<[string, keyof HospitalInfo]> = [
      ['dir', 'directorName'],
      ['hn', 'name'],
      ['prov', 'province'],
      ['gov', 'governingBody'],
      ['qu', 'qualityUnitName'],
      ['qh', 'qualityHeadName'],
      ['rp', 'reportPreparerName'],
      ['hl', 'hotline'],
      ['qp', 'qualityPhone'],
    ];
    let changed = false;
    for (const [param, field] of fields) {
      const value = params.get(param)?.trim();
      if (value && value !== current[field]) {
        (updated[field] as string) = value;
        changed = true;
      }
    }
    if (changed) saveHospitalInfo(updated);
    return updated;
  } catch {
    return current;
  }
};

export const getStoredDepartments = (): HospitalDepartment[] => {
  if (!isBrowser) return HOSPITAL_DEPARTMENTS;
  try {
    const raw = localStorage.getItem(DEPARTMENTS_KEY);
    if (!raw) {
      localStorage.setItem(DEPARTMENTS_KEY, JSON.stringify(HOSPITAL_DEPARTMENTS));
      return HOSPITAL_DEPARTMENTS;
    }
    return JSON.parse(raw);
  } catch (error) {
    console.error('Lỗi đọc danh mục khoa phòng:', error);
    return HOSPITAL_DEPARTMENTS;
  }
};

export const saveDepartments = (
  departments: HospitalDepartment[],
  skipServerPush = false
): void => {
  try {
    if (isBrowser) localStorage.setItem(DEPARTMENTS_KEY, JSON.stringify(departments));
    if (!skipServerPush) {
      notifyLocalListeners({ type: 'DEPARTMENTS_UPDATED', timestamp: new Date().toISOString() });
      void pushStateToServer({ departments });
    }
  } catch (error) {
    console.error('Lỗi lưu danh mục khoa phòng:', error);
  }
};

export const getStoredIncidents = (): IncidentReport[] => {
  if (!isBrowser) return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: IncidentReport[] = JSON.parse(raw);
    return sortIncidentsNewestFirst(
      parsed.filter((item) => item && item.id && !LEGACY_DEMO_INCIDENT_IDS.has(item.id))
    );
  } catch (error) {
    console.error('Lỗi đọc cơ sở dữ liệu sự cố:', error);
    return [];
  }
};

export const saveIncidents = (incidents: IncidentReport[], skipServerPush = false): void => {
  try {
    const sorted = sortIncidentsNewestFirst(
      incidents.filter((item) => item && item.id && !LEGACY_DEMO_INCIDENT_IDS.has(item.id))
    );
    if (isBrowser) localStorage.setItem(STORAGE_KEY, JSON.stringify(sorted));
    if (!skipServerPush) {
      notifyLocalListeners({ type: 'INCIDENTS_UPDATED', timestamp: new Date().toISOString() });
      // Lưu từng hồ sơ qua API riêng; không gửi incidents vào /api/state.
      for (const item of sorted) pushIncidentInBackground(item);
    }
  } catch (error) {
    console.error('Lỗi lưu trữ cơ sở dữ liệu sự cố:', error);
  }
};

export const getStoredNotifications = (): NotificationItem[] => {
  if (!isBrowser) return [];
  try {
    const raw = localStorage.getItem(NOTIFICATIONS_KEY);
    if (!raw) return [];
    const parsed: NotificationItem[] = JSON.parse(raw);
    return parsed.filter((item) => item && !LEGACY_DEMO_INCIDENT_IDS.has(item.incidentId));
  } catch {
    return [];
  }
};

export const saveNotifications = (
  notifications: NotificationItem[],
  skipServerPush = false
): void => {
  try {
    const cleaned = notifications.filter(
      (item) => item && item.id && !LEGACY_DEMO_INCIDENT_IDS.has(item.incidentId)
    );
    if (isBrowser) localStorage.setItem(NOTIFICATIONS_KEY, JSON.stringify(cleaned));
    if (!skipServerPush) void pushStateToServer({ notifications: cleaned });
  } catch (error) {
    console.error('Lỗi lưu thông báo:', error);
  }
};

export const addNotification = (
  item: Omit<NotificationItem, 'id' | 'createdAt' | 'read'>,
  skipServerPush = false
): NotificationItem => {
  const all = getStoredNotifications();
  const newItem: NotificationItem = {
    ...item,
    id: `note-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    createdAt: new Date().toISOString(),
    read: false,
  };
  saveNotifications([newItem, ...all], skipServerPush);
  return newItem;
};

export const markNotificationAsRead = (id: string): void => {
  const updated = getStoredNotifications().map((item) =>
    item.id === id ? { ...item, read: true } : item
  );
  saveNotifications(updated);
};

export const markAllNotificationsAsRead = (): void => {
  saveNotifications(getStoredNotifications().map((item) => ({ ...item, read: true })));
};

export const getGoogleFormConfig = (): StorageGoogleFormConfig => {
  if (!isBrowser) return getDefaultFormConfig();
  try {
    const raw = localStorage.getItem(GOOGLE_FORM_CONFIG_KEY);
    if (!raw) {
      const defaults = getDefaultFormConfig();
      localStorage.setItem(GOOGLE_FORM_CONFIG_KEY, JSON.stringify(defaults));
      return defaults;
    }
    return { ...getDefaultFormConfig(), ...JSON.parse(raw) };
  } catch {
    return getDefaultFormConfig();
  }
};

export const saveGoogleFormConfig = (
  config: StorageGoogleFormConfig,
  skipServerPush = false
): void => {
  try {
    if (isBrowser) localStorage.setItem(GOOGLE_FORM_CONFIG_KEY, JSON.stringify(config));
    if (!skipServerPush) {
      const { autoSyncEnabled, ...serverConfig } = config;
      void pushStateToServer({
        formConfig: { ...serverConfig, autoSyncEnabled },
      });
    }
  } catch (error) {
    console.error('Lỗi lưu cấu hình Google Form:', error);
  }
};

export const renameDepartmentInIncidents = (oldName: string, newName: string): void => {
  if (!oldName || !newName || oldName === newName) return;
  const updated = getStoredIncidents().map((incident) => ({
    ...incident,
    department: incident.department === oldName ? newName : incident.department,
    assignedDepartment:
      incident.assignedDepartment === oldName ? newName : incident.assignedDepartment,
    reporterDepartment:
      incident.reporterDepartment === oldName ? newName : incident.reporterDepartment,
  }));
  saveIncidents(updated);
};

export const createIncident = async (
  payload: Omit<IncidentReport, 'id' | 'trackingCode' | 'createdAt' | 'updatedAt' | 'timeline'>,
  actorName: string,
  actorRoleTitle: string
): Promise<IncidentReport> => {
  const all = getStoredIncidents();
  const year = new Date().getFullYear();
  let maxNumber = 0;

  for (const item of all) {
    const match = item.id.match(/SCI-\d{4}-(\d+)/);
    if (match) maxNumber = Math.max(maxNumber, Number.parseInt(match[1], 10) || 0);
  }

  // Mã có thêm hậu tố ngẫu nhiên nếu hai thiết bị tạo cùng số thứ tự.
  const nextNumber = maxNumber + 1;
  const baseId = `SCI-${year}-${String(nextNumber).padStart(4, '0')}`;
  const id = all.some((item) => item.id === baseId)
    ? `${baseId}-${Math.floor(10 + Math.random() * 90)}`
    : baseId;
  const trackingCode = `TK-${Math.floor(1000 + Math.random() * 9000)}`;
  const now = new Date().toISOString();

  const newIncident: IncidentReport = {
    ...payload,
    id,
    trackingCode,
    createdAt: now,
    updatedAt: now,
    timeline: [
      {
        id: `tl-${Date.now()}`,
        timestamp: now,
        actor: actorName || 'Hệ thống',
        role: actorRoleTitle,
        action: 'Khởi tạo phiếu báo cáo sự cố y khoa',
        comment: `Đã tiếp nhận báo cáo (${payload.source})`,
      },
    ],
    auditLog: [
      {
        id: `aud-${Date.now()}`,
        timestamp: now,
        actor: actorName || 'Hệ thống',
        role: actorRoleTitle,
        action: 'Khởi tạo hồ sơ báo cáo',
        details: `Tạo mới phiếu báo cáo mức độ ${payload.severity} tại ${payload.department}`,
      },
    ],
  };

  const newNotification = {
    incidentId: id,
    title:
      payload.severity === 'NC3'
        ? `BÁO ĐỘNG ĐỎ SỰ CỐ ${payload.severity} MỚI! (Hạn 01h)`
        : `Báo cáo sự cố mới (${payload.severity})`,
    message: `${payload.department}: ${payload.title}`,
    severity: payload.severity,
    type: payload.severity === 'NC3' ? 'SENTINEL_ALERT' as const : 'NEW_REPORT' as const,
  };
  const notification: NotificationItem = {
    ...newNotification,
    id: `note-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    createdAt: now,
    read: false,
  };

  // Chỉ báo thành công và ghi vào bộ nhớ đệm sau khi Firestore xác nhận.
  await pushIncidentToServer(newIncident, notification);

  addMySubmittedIncidentId(id);
  saveIncidents([newIncident, ...all], true);
  notifyLocalListeners({
    type: 'INCIDENT_CREATED',
    incidentId: id,
    incidentTitle: newIncident.title,
    department: newIncident.department,
    timestamp: now,
  });
  saveNotifications([notification, ...getStoredNotifications().filter((item) => item.id !== notification.id)], true);
  return newIncident;
};

const persistUpdatedIncident = (
  updated: IncidentReport,
  notification?: NotificationItem
): void => {
  const all = getStoredIncidents();
  const index = all.findIndex((item) => item.id === updated.id);
  if (index >= 0) all[index] = updated;
  else all.unshift(updated);
  saveIncidents(all, true);
  if (notification) {
    const notes = getStoredNotifications().filter((item) => item.id !== notification.id);
    saveNotifications([notification, ...notes], true);
  }
  notifyLocalListeners({
    type: 'INCIDENT_UPDATED',
    incidentId: updated.id,
    incidentTitle: updated.title,
    department: updated.department,
    timestamp: new Date().toISOString(),
  });
  pushIncidentInBackground(updated, notification);
};

export const updateIncidentStatus = (
  id: string,
  newStatus: IncidentStatus,
  actorName: string,
  actorRoleTitle: string,
  comment: string,
  additionalData?: Partial<IncidentReport>
): IncidentReport | null => {
  const all = getStoredIncidents();
  const current = all.find((item) => item.id === id);
  if (!current) return null;
  const now = new Date().toISOString();
  const auditEntry: AuditLogEntry = {
    id: `aud-${Date.now()}`,
    timestamp: now,
    actor: actorName,
    role: actorRoleTitle,
    action: `Chuyển trạng thái sang "${newStatus}"`,
    details: comment || `Cập nhật trạng thái từ ${current.status} sang ${newStatus}`,
    previousValue: current.status,
    newValue: newStatus,
  };
  const updated: IncidentReport = {
    ...current,
    ...additionalData,
    status: newStatus,
    updatedAt: now,
    timeline: [
      ...current.timeline,
      {
        id: `tl-${Date.now()}`,
        timestamp: now,
        actor: actorName,
        role: actorRoleTitle,
        action: `Chuyển trạng thái sang: ${newStatus}`,
        comment: comment || undefined,
      },
    ],
    auditLog: [...(current.auditLog || []), auditEntry],
  };
  const notification = addNotification(
    {
      incidentId: id,
      title: `Cập nhật tiến độ: ${updated.id}`,
      message: `${actorName} đã cập nhật sự cố tại ${updated.department} thành "${newStatus}"`,
      severity: updated.severity,
      type: 'STATUS_CHANGE',
    },
    true
  );
  persistUpdatedIncident(updated, notification);
  return updated;
};

export const cancelIncident = (
  id: string,
  reason: string,
  actorName: string,
  actorRoleTitle: string,
  detailReason?: string
): IncidentReport | null => {
  const current = getStoredIncidents().find((item) => item.id === id);
  if (!current) return null;
  const now = new Date().toISOString();
  const fullReason = detailReason ? `${reason}: ${detailReason}` : reason;
  const auditEntry: AuditLogEntry = {
    id: `aud-${Date.now()}`,
    timestamp: now,
    actor: actorName,
    role: actorRoleTitle,
    action: 'Hủy phiếu báo cáo sự cố',
    details: `Lý do hủy: ${fullReason}`,
    previousValue: current.status,
    newValue: 'CANCELLED',
  };
  const updated: IncidentReport = {
    ...current,
    status: 'CANCELLED',
    cancellationReason: fullReason,
    cancelledBy: actorName,
    cancelledAt: now,
    updatedAt: now,
    timeline: [
      ...current.timeline,
      {
        id: `tl-${Date.now()}`,
        timestamp: now,
        actor: actorName,
        role: actorRoleTitle,
        action: 'Hủy phiếu báo cáo sự cố y khoa',
        comment: `Lý do hủy hồ sơ: ${reason}`,
      },
    ],
    auditLog: [...(current.auditLog || []), auditEntry],
  };
  const notification = addNotification(
    {
      incidentId: id,
      title: `Hồ sơ đã bị hủy: ${updated.id}`,
      message: `${actorName} đã hủy phiếu tại ${updated.department}. Lý do: ${reason}`,
      severity: updated.severity,
      type: 'STATUS_CHANGE',
    },
    true
  );
  persistUpdatedIncident(updated, notification);
  return updated;
};

export const updateIncidentDetails = (
  id: string,
  updates: Partial<IncidentReport>,
  actorName: string,
  actorRoleTitle: string
): IncidentReport | null => {
  const current = getStoredIncidents().find((item) => item.id === id);
  if (!current) return null;
  const now = new Date().toISOString();
  const newSeverity = updates.severity || current.severity;
  const auditEntry: AuditLogEntry = {
    id: `aud-${Date.now()}`,
    timestamp: now,
    actor: actorName,
    role: actorRoleTitle,
    action: 'Chỉnh sửa hồ sơ sự cố',
    details: `Cập nhật thông tin chi tiết (${updates.title || current.title})`,
  };
  const updated: IncidentReport = {
    ...current,
    ...updates,
    id: current.id,
    trackingCode: current.trackingCode,
    createdAt: current.createdAt,
    updatedAt: now,
    priority:
      newSeverity === 'NC3' ? 'URGENT' : newSeverity === 'NC2' ? 'HIGH' : 'NORMAL',
    timeline: [
      ...current.timeline,
      {
        id: `tl-${Date.now()}`,
        timestamp: now,
        actor: actorName,
        role: actorRoleTitle,
        action: 'Chỉnh sửa thông tin phiếu báo cáo sự cố',
        comment: `Đã cập nhật nội dung hồ sơ sự cố (${updates.title || current.title})`,
      },
    ],
    auditLog: [...(current.auditLog || []), auditEntry],
  };
  const notification = addNotification(
    {
      incidentId: id,
      title: `Đã chỉnh sửa hồ sơ: ${updated.id}`,
      message: `${actorName} đã cập nhật thông tin sự cố tại ${updated.department}`,
      severity: updated.severity,
      type: 'STATUS_CHANGE',
    },
    true
  );
  persistUpdatedIncident(updated, notification);
  return updated;
};

export const deleteIncident = (id: string): boolean => {
  const all = getStoredIncidents();
  if (!all.some((item) => item.id === id)) return false;
  saveIncidents(all.filter((item) => item.id !== id), true);
  saveNotifications(
    getStoredNotifications().filter((item) => item.incidentId !== id),
    true
  );
  notifyLocalListeners({
    type: 'INCIDENT_DELETED',
    incidentId: id,
    timestamp: new Date().toISOString(),
  });

  void (async () => {
    try {
      const headers = await getTokenHeaders();
      const response = await fetch(`/api/incidents/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      console.error('Không thể xóa sự cố trên Firestore:', error);
    }
  })();
  return true;
};

export const updateIncidentInvestigation = (
  id: string,
  rcaData: IncidentReport['rootCauseAnalysis'],
  actionPlanData: IncidentReport['actionPlan'],
  actorName: string,
  actorRoleTitle: string
): IncidentReport | null => {
  const current = getStoredIncidents().find((item) => item.id === id);
  if (!current) return null;
  const now = new Date().toISOString();
  const updated: IncidentReport = {
    ...current,
    rootCauseAnalysis: rcaData,
    actionPlan: actionPlanData,
    status: actionPlanData ? 'ACTION_REQUIRED' : 'INVESTIGATING',
    updatedAt: now,
    timeline: [
      ...current.timeline,
      {
        id: `tl-${Date.now()}`,
        timestamp: now,
        actor: actorName,
        role: actorRoleTitle,
        action: 'Cập nhật phân tích RCA & Kế hoạch hành động CAPA',
        comment: rcaData?.summary
          ? `Nguyên nhân cốt lõi: ${rcaData.summary}`
          : 'Đã phân tích các yếu tố con người, quy trình và môi trường.',
      },
    ],
  };
  const notification = addNotification(
    {
      incidentId: id,
      title: `Đã hoàn tất phân tích RCA cho ${updated.id}`,
      message: `${actorName} đã trình kế hoạch hành động khắc phục phòng ngừa`,
      severity: updated.severity,
      type: 'STATUS_CHANGE',
    },
    true
  );
  persistUpdatedIncident(updated, notification);
  return updated;
};

export const submitPatientFeedback = (
  id: string,
  rating: number,
  comment: string
): IncidentReport | null => {
  const current = getStoredIncidents().find((item) => item.id === id);
  if (!current) return null;
  const now = new Date().toISOString();
  const updated: IncidentReport = {
    ...current,
    feedback: {
      satisfactionRating: rating,
      feedbackComment: comment,
      updatedAt: now,
    },
    updatedAt: now,
    timeline: [
      ...current.timeline,
      {
        id: `tl-${Date.now()}`,
        timestamp: now,
        actor: current.reporterName || 'Người bệnh / Thân nhân',
        role: 'Bệnh nhân',
        action: `Gửi đánh giá giải quyết sự cố (${rating}/5 sao)`,
        comment: comment || undefined,
      },
    ],
  };
  persistUpdatedIncident(updated);
  return updated;
};

export const filterIncidentsByRole = (
  incidents: IncidentReport[],
  role: UserRole,
  userDepartment?: string,
  patientTrackingCode?: string
): IncidentReport[] => {
  const mySubmittedIds = new Set(getMySubmittedIncidentIds());

  if (role === 'MANAGER' || role === 'ADMIN') return incidents;

  if (role === 'STAFF') {
    if (!userDepartment) return incidents.filter((item) => mySubmittedIds.has(item.id));
    return incidents.filter(
      (item) =>
        mySubmittedIds.has(item.id) ||
        item.department === userDepartment ||
        item.assignedDepartment === userDepartment ||
        item.reporterDepartment === userDepartment
    );
  }

  if (role === 'PATIENT') {
    if (patientTrackingCode?.trim()) {
      const query = patientTrackingCode.trim().toUpperCase();
      return incidents.filter(
        (item) =>
          item.trackingCode.toUpperCase() === query || item.id.toUpperCase() === query
      );
    }
    return incidents.filter(
      (item) => mySubmittedIds.has(item.id) || item.source === 'PATIENT_PORTAL'
    );
  }
  return [];
};

export const syncWithCentralServer = async (): Promise<boolean> => {
  try {
    const token = await getFirebaseIdToken();
    if (!token) return false;

    const response = await fetch(`/api/state?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        Authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) return false;
    const serverState = await response.json();
    return applyServerStateToLocal(serverState);
  } catch (error) {
    console.error('Lỗi đồng bộ dữ liệu từ Firestore:', error);
    return false;
  }
};

const applyServerStateToLocal = (serverState: any): boolean => {
  if (!serverState || !isBrowser) return false;
  let changed = false;

  const apply = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    const next = JSON.stringify(value);
    if (localStorage.getItem(key) !== next) {
      localStorage.setItem(key, next);
      changed = true;
    }
  };

  if (serverState.hospitalInfo) apply(HOSPITAL_INFO_KEY, serverState.hospitalInfo);
  if (Array.isArray(serverState.departments)) apply(DEPARTMENTS_KEY, serverState.departments);
  if (Array.isArray(serverState.incidents)) {
    apply(
      STORAGE_KEY,
      sortIncidentsNewestFirst(
        serverState.incidents.filter(
          (item: IncidentReport) => item && !LEGACY_DEMO_INCIDENT_IDS.has(item.id)
        )
      )
    );
  }
  if (Array.isArray(serverState.notifications)) {
    apply(
      NOTIFICATIONS_KEY,
      serverState.notifications.filter(
        (item: NotificationItem) => item && !LEGACY_DEMO_INCIDENT_IDS.has(item.incidentId)
      )
    );
  }
  if (serverState.formConfig) apply(GOOGLE_FORM_CONFIG_KEY, serverState.formConfig);
  if (serverState.qualityAssessment) apply(QUALITY_ASSESSMENT_KEY, serverState.qualityAssessment);
  return changed;
};

export const subscribeToRealtimeUpdates = (
  onDataUpdated: (event?: RealtimeSyncEvent) => void
): (() => void) => {
  let stopped = false;
  const sync = async (eventType: string) => {
    const updated = await syncWithCentralServer();
    if (!stopped && updated) {
      onDataUpdated({ type: eventType, timestamp: new Date().toISOString() });
    }
  };

  void sync('INITIAL_SYNC');

  const handleBroadcast = (message: MessageEvent<RealtimeSyncEvent>) => {
    onDataUpdated(message.data);
  };
  broadcastChannel?.addEventListener('message', handleBroadcast);

  const handleStorage = (event: StorageEvent) => {
    if (
      event.key === STORAGE_KEY ||
      event.key === HOSPITAL_INFO_KEY ||
      event.key === DEPARTMENTS_KEY ||
      event.key === NOTIFICATIONS_KEY
    ) {
      onDataUpdated({ type: 'STORAGE_EVENT', timestamp: new Date().toISOString() });
    }
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', handleStorage);

  const handleFocus = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void sync('TAB_FOCUS_SYNC');
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleFocus);
  }
  if (typeof window !== 'undefined') window.addEventListener('focus', handleFocus);

  // Polling có Authorization header; không dùng EventSource không hỗ trợ header Bearer.
  const pollTimer = setInterval(() => {
    void sync('POLL_SYNC');
  }, 4000);

  return () => {
    stopped = true;
    broadcastChannel?.removeEventListener('message', handleBroadcast);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', handleFocus);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleFocus);
    }
    clearInterval(pollTimer);
  };
};

export const exportDatabaseJSON = (): string => {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      version: '3.0',
      hospital: getHospitalInfo().name,
      hospitalInfo: getHospitalInfo(),
      departments: getStoredDepartments(),
      system: 'MedIncident - Hệ thống Báo cáo Sự cố Y khoa',
      incidents: getStoredIncidents(),
      notifications: getStoredNotifications(),
      formConfig: getGoogleFormConfig(),
      qualityAssessment: getStoredQualityAssessment(),
    },
    null,
    2
  );
};

export const importDatabaseJSON = (
  jsonString: string
): { success: boolean; count: number; error?: string } => {
  try {
    const data = JSON.parse(jsonString);
    if (!Array.isArray(data.incidents)) {
      return {
        success: false,
        count: 0,
        error: 'File dữ liệu không đúng định dạng chuẩn MedIncident.',
      };
    }
    saveIncidents(data.incidents);
    if (Array.isArray(data.notifications)) saveNotifications(data.notifications);
    if (data.formConfig) saveGoogleFormConfig(data.formConfig);
    if (data.hospitalInfo) saveHospitalInfo(data.hospitalInfo);
    if (Array.isArray(data.departments)) saveDepartments(data.departments);
    if (data.qualityAssessment) saveQualityAssessment(data.qualityAssessment);
    return { success: true, count: data.incidents.length };
  } catch (error) {
    return {
      success: false,
      count: 0,
      error: error instanceof Error ? error.message : 'Lỗi cú pháp JSON.',
    };
  }
};

/**
 * Chỉ đặt lại bộ nhớ đệm cục bộ. Không xóa dữ liệu Firestore.
 * Việc xóa dữ liệu trung tâm phải có quy trình riêng và xác nhận ADMIN.
 */
export const resetToInitialHospitalData = (): void => {
  if (!isBrowser) return;
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(NOTIFICATIONS_KEY);
  localStorage.removeItem(GOOGLE_FORM_CONFIG_KEY);
  localStorage.removeItem(HOSPITAL_INFO_KEY);
  localStorage.removeItem(DEPARTMENTS_KEY);
  localStorage.removeItem(MY_SUBMITTED_IDS_KEY);
  localStorage.removeItem(QUALITY_ASSESSMENT_KEY);
  getHospitalInfo();
  getStoredDepartments();
  getGoogleFormConfig();
  getStoredQualityAssessment();
};
