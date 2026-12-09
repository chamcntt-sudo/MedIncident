import 'dotenv/config';
import {
  applicationDefault,
  cert,
  getApp,
  getApps,
  initializeApp,
} from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  HOSPITAL_DEPARTMENTS,
  DEFAULT_HOSPITAL_INFO,
  DEFAULT_QUALITY_ASSESSMENT,
} from './src/data/mockHospitalData';
import {
  IncidentReport,
  NotificationItem,
  HospitalDepartment,
  HospitalInfo,
  QualityAssessmentState,
} from './src/types/incident';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface CentralDatabaseState {
  hospitalInfo: HospitalInfo;
  departments: HospitalDepartment[];
  incidents: IncidentReport[];
  notifications: NotificationItem[];
  formConfig: {
    formId: string;
    formUrl: string;
    lastSyncedAt?: string;
    syncCount: number;
    autoSyncEnabled?: boolean;
  };
  qualityAssessment?: QualityAssessmentState;
  updatedAt: string;
}

interface AuthenticatedUser {
  uid: string;
  role: string;
  department?: string;
}

const LEGACY_DEMO_INCIDENT_IDS = new Set([
  'SCI-2026-0038',
  'SCI-2026-0039',
  'SCI-2026-0040',
  'SCI-2026-0041',
  'SCI-2026-0042',
  'SCI-2026-0043',
]);

const DEFAULT_FORM_CONFIG: CentralDatabaseState['formConfig'] = {
  formId: '1FAIpQLSeDUZJEuDw6oQeqxkHe5Yz34_P1pv4oef21u59rtKmkSwppXA',
  formUrl:
    'https://docs.google.com/forms/d/e/1FAIpQLSeDUZJEuDw6oQeqxkHe5Yz34_P1pv4oef21u59rtKmkSwppXA/viewform?usp=header',
  syncCount: 0,
  autoSyncEnabled: true,
};

function getDefaultState(): CentralDatabaseState {
  return {
    hospitalInfo: { ...DEFAULT_HOSPITAL_INFO },
    departments: [...HOSPITAL_DEPARTMENTS],
    incidents: [],
    notifications: [],
    qualityAssessment: DEFAULT_QUALITY_ASSESSMENT,
    formConfig: { ...DEFAULT_FORM_CONFIG },
    updatedAt: new Date().toISOString(),
  };
}

function sortIncidentsNewestFirst(incidents: IncidentReport[]): IncidentReport[] {
  return [...incidents].sort((a, b) => {
    const timeA = new Date(a.createdAt || a.incidentTime || 0).getTime();
    const timeB = new Date(b.createdAt || b.incidentTime || 0).getTime();
    return timeB - timeA;
  });
}

const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
const projectId = process.env.FIREBASE_PROJECT_ID;
const databaseId = process.env.FIRESTORE_DATABASE_ID;

if (!projectId || !databaseId) {
  throw new Error('Thiếu FIREBASE_PROJECT_ID hoặc FIRESTORE_DATABASE_ID');
}

const firebaseAdminApp =
  getApps().length > 0
    ? getApp()
    : initializeApp({
        credential: serviceAccountPath
          ? cert(JSON.parse(fs.readFileSync(serviceAccountPath, 'utf-8')))
          : applicationDefault(),
        projectId,
      });

const adminFirestore = getFirestore(firebaseAdminApp, databaseId);
const incidentsCollection = adminFirestore.collection('incidents');
const notificationsCollection = adminFirestore.collection('notifications');
const configDocument = adminFirestore.collection('system').doc('config');

let dbState: CentralDatabaseState = getDefaultState();
let databaseReady = false;
const sseClients = new Set<express.Response>();

async function verifyToken(token: string): Promise<AuthenticatedUser> {
  const decodedToken = await getAuth(firebaseAdminApp).verifyIdToken(token);
  const userDoc = await adminFirestore.collection('users').doc(decodedToken.uid).get();

  if (!userDoc.exists) throw new Error('USER_NOT_FOUND');
  const userData = userDoc.data();

  if (userData?.active !== true) throw new Error('ACCOUNT_DISABLED');

  return {
    uid: decodedToken.uid,
    role: String(userData.role || '').toUpperCase(),
    department: userData.department ? String(userData.department) : undefined,
  };
}

async function verifyUser(req: express.Request): Promise<AuthenticatedUser> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) throw new Error('UNAUTHORIZED');
  return verifyToken(authHeader.substring(7));
}

async function requireAdmin(req: express.Request): Promise<AuthenticatedUser> {
  const user = await verifyUser(req);
  if (user.role !== 'ADMIN') throw new Error('FORBIDDEN');
  return user;
}

function sendAuthError(res: express.Response, error: unknown) {
  const message = error instanceof Error ? error.message : 'UNAUTHORIZED';
  const status = message === 'FORBIDDEN' ? 403 : 401;
  res.status(status).json({ success: false, error: message });
}

function broadcastState(eventType = 'STATE_UPDATED', extra?: Record<string, unknown>) {
  const payload = JSON.stringify({ type: eventType, state: dbState, ...extra });
  for (const client of sseClients) {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

function isLegacyIncident(incident: IncidentReport) {
  return !incident || !incident.id || LEGACY_DEMO_INCIDENT_IDS.has(incident.id);
}

async function loadDatabaseFromFirestore(): Promise<void> {
  const [configSnap, incidentSnap, notificationSnap] = await Promise.all([
    configDocument.get(),
    incidentsCollection.get(),
    notificationsCollection.get(),
  ]);

  const defaults = getDefaultState();
  const config = configSnap.exists ? configSnap.data() || {} : {};

  const incidents = incidentSnap.docs
    .map((doc) => doc.data() as IncidentReport)
    .filter((item) => !isLegacyIncident(item));

  const notifications = notificationSnap.docs
    .map((doc) => doc.data() as NotificationItem)
    .filter((item) => item && item.id && !LEGACY_DEMO_INCIDENT_IDS.has(item.incidentId));

  dbState = {
    ...defaults,
    hospitalInfo: { ...defaults.hospitalInfo, ...(config.hospitalInfo || {}) },
    departments: Array.isArray(config.departments) ? config.departments : defaults.departments,
    formConfig: { ...defaults.formConfig, ...(config.formConfig || {}) },
    qualityAssessment: config.qualityAssessment || defaults.qualityAssessment,
    incidents: sortIncidentsNewestFirst(incidents),
    notifications: notifications.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    ),
    updatedAt: String(config.updatedAt || new Date().toISOString()),
  };

  // Chỉ khởi tạo cấu hình mặc định khi tài liệu cấu hình chưa tồn tại.
  // Không tự tạo sự cố mẫu và không ghi đè dữ liệu người dùng.
  if (!configSnap.exists) {
    await configDocument.set({
      hospitalInfo: dbState.hospitalInfo,
      departments: dbState.departments,
      formConfig: dbState.formConfig,
      qualityAssessment: dbState.qualityAssessment,
      updatedAt: dbState.updatedAt,
    });
  }

  databaseReady = true;
  console.log(
    `Firestore đã sẵn sàng: ${dbState.incidents.length} sự cố, ${dbState.notifications.length} thông báo.`
  );
}

async function saveConfigToFirestore(): Promise<void> {
  dbState.updatedAt = new Date().toISOString();
  await configDocument.set(
    {
      hospitalInfo: dbState.hospitalInfo,
      departments: dbState.departments,
      formConfig: dbState.formConfig,
      qualityAssessment: dbState.qualityAssessment,
      updatedAt: dbState.updatedAt,
    },
    { merge: true }
  );
}

async function saveNotificationToFirestore(notification: NotificationItem): Promise<void> {
  await notificationsCollection.doc(notification.id).set(notification, { merge: true });
}

async function saveIncidentToFirestore(incident: IncidentReport): Promise<void> {
  await incidentsCollection.doc(incident.id).set(incident);
}

async function persistNotifications(incoming: NotificationItem[]): Promise<void> {
  const map = new Map(dbState.notifications.map((item) => [item.id, item]));
  for (const item of incoming) {
    if (!item?.id || LEGACY_DEMO_INCIDENT_IDS.has(item.incidentId)) continue;
    const old = map.get(item.id);
    if (!old) map.set(item.id, item);
    else if (item.read && !old.read) map.set(item.id, { ...old, read: true });
  }

  const merged = Array.from(map.values());
  // Firestore batches are limited to 500 writes.
  for (let i = 0; i < incoming.length; i += 400) {
    const batch = adminFirestore.batch();
    for (const item of incoming.slice(i, i + 400)) {
      if (item?.id && !LEGACY_DEMO_INCIDENT_IDS.has(item.incidentId)) {
        batch.set(notificationsCollection.doc(item.id), item, { merge: true });
      }
    }
    await batch.commit();
  }
  dbState.notifications = merged.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

async function startServer() {
  // Không mở cổng nhận yêu cầu trước khi tải dữ liệu Firestore xong.
  await loadDatabaseFromFirestore();

  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ success: true, database: 'firestore', ready: databaseReady });
  });

  app.get('/api/admin/stats', async (req, res) => {
    try {
      await requireAdmin(req);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        incidentCount: dbState.incidents.length,
        notificationCount: dbState.notifications.length,
        updatedAt: dbState.updatedAt,
        database: 'Firestore',
      });
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  // SSE chỉ chấp nhận Firebase token trong query nếu có client tương thích.
  // Ứng dụng hiện đồng bộ bằng polling có Authorization header.
  app.get('/api/stream', async (req, res) => {
    try {
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      if (!token) throw new Error('UNAUTHORIZED');
      await verifyToken(token);
    } catch (error) {
      sendAuthError(res, error);
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'INITIAL_STATE', state: dbState })}\n\n`);
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(': keep-alive\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.get('/api/state', async (req, res) => {
    try {
      const user = await verifyUser(req);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');

      // Không gửi toàn bộ hồ sơ bệnh nhân cho tài khoản PATIENT.
      // STAFF chỉ nhận hồ sơ thuộc khoa/phòng của mình.
      let visibleIncidents = dbState.incidents;
      if (user.role === 'STAFF') {
        const department = String(user.department || '').trim().toLowerCase();
        visibleIncidents = department
          ? dbState.incidents.filter(
              (item) =>
                String(item.department || '').trim().toLowerCase() === department ||
                String(item.assignedDepartment || '').trim().toLowerCase() === department ||
                String(item.reporterDepartment || '').trim().toLowerCase() === department
            )
          : [];
      } else if (user.role !== 'ADMIN' && user.role !== 'MANAGER') {
        visibleIncidents = [];
      }

      const visibleIds = new Set(visibleIncidents.map((item) => item.id));
      const visibleNotifications =
        user.role === 'ADMIN' || user.role === 'MANAGER'
          ? dbState.notifications
          : dbState.notifications.filter((item) => visibleIds.has(item.incidentId));

      res.json({
        ...dbState,
        incidents: visibleIncidents,
        notifications: visibleNotifications,
      });
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  // Chỉ ADMIN được cập nhật cấu hình và hợp nhất dữ liệu nhập khẩu.
  app.post('/api/state', async (req, res) => {
    try {
      await requireAdmin(req);
      const body = req.body as Partial<CentralDatabaseState>;

      if (Object.prototype.hasOwnProperty.call(body, 'incidents')) {
        res.status(400).json({
          success: false,
          error: 'Không gửi danh sách sự cố qua API cấu hình. Hãy dùng /api/incidents.',
        });
        return;
      }

      if (body.hospitalInfo) {
        dbState.hospitalInfo = { ...dbState.hospitalInfo, ...body.hospitalInfo };
      }
      if (Array.isArray(body.departments)) dbState.departments = body.departments;
      if (body.formConfig) dbState.formConfig = { ...dbState.formConfig, ...body.formConfig };
      if (body.qualityAssessment) dbState.qualityAssessment = body.qualityAssessment;
      if (Array.isArray(body.notifications)) {
        await persistNotifications(body.notifications);
      }

      await saveConfigToFirestore();
      broadcastState('STATE_UPDATED');
      res.json({ success: true, state: dbState });
    } catch (error) {
      console.error('Lỗi lưu cấu hình Firestore:', error);
      sendAuthError(res, error);
    }
  });

  // Hợp nhất bản sao lưu: chỉ ADMIN; ghi từng hồ sơ vào collection Firestore.
  app.post('/api/state/merge', async (req, res) => {
    try {
      await requireAdmin(req);
      const incoming = req.body as Partial<CentralDatabaseState>;

      if (Array.isArray(incoming.incidents)) {
        for (const incident of incoming.incidents) {
          if (isLegacyIncident(incident)) continue;
          const ref = incidentsCollection.doc(incident.id);
          const snap = await ref.get();
          const existing = snap.exists ? (snap.data() as IncidentReport) : undefined;
          const newTime = new Date(incident.updatedAt || incident.createdAt || 0).getTime();
          const oldTime = existing
            ? new Date(existing.updatedAt || existing.createdAt || 0).getTime()
            : -1;
          if (!existing || (Number.isFinite(newTime) && newTime > oldTime)) {
            await ref.set(incident);
          }
        }
      }

      if (Array.isArray(incoming.notifications)) {
        await persistNotifications(incoming.notifications);
      }
      if (incoming.hospitalInfo) {
        dbState.hospitalInfo = { ...dbState.hospitalInfo, ...incoming.hospitalInfo };
      }
      if (Array.isArray(incoming.departments)) dbState.departments = incoming.departments;
      if (incoming.formConfig) dbState.formConfig = { ...dbState.formConfig, ...incoming.formConfig };
      if (incoming.qualityAssessment) dbState.qualityAssessment = incoming.qualityAssessment;

      await saveConfigToFirestore();
      const [incidentSnap, notificationSnap] = await Promise.all([
        incidentsCollection.get(),
        notificationsCollection.get(),
      ]);
      dbState.incidents = sortIncidentsNewestFirst(
        incidentSnap.docs
          .map((doc) => doc.data() as IncidentReport)
          .filter((item) => !isLegacyIncident(item))
      );
      dbState.notifications = notificationSnap.docs.map(
        (doc) => doc.data() as NotificationItem
      );
      broadcastState('STATE_MERGED');
      res.json({ success: true, state: dbState });
    } catch (error) {
      console.error('Lỗi hợp nhất dữ liệu:', error);
      sendAuthError(res, error);
    }
  });

  // Tạo mới công khai qua QR; cập nhật hồ sơ đã tồn tại phải đăng nhập.
  app.post('/api/incidents', async (req, res) => {
    try {
      const { incident, notification } = req.body as {
        incident?: IncidentReport;
        notification?: NotificationItem;
      };

      if (!incident?.id || !incident.title || !incident.department) {
        res.status(400).json({ success: false, error: 'Thiếu dữ liệu sự cố bắt buộc.' });
        return;
      }
      if (isLegacyIncident(incident)) {
        res.status(400).json({ success: false, error: 'Mã sự cố không hợp lệ.' });
        return;
      }

      let user: AuthenticatedUser | null = null;
      try {
        user = await verifyUser(req);
      } catch {
        user = null;
      }

      const incidentRef = incidentsCollection.doc(incident.id);
      const transactionResult = await adminFirestore.runTransaction(async (transaction) => {
        const existingSnap = await transaction.get(incidentRef);
        const isNew = !existingSnap.exists;

        if (!isNew) {
          if (!user) throw new Error('UNAUTHORIZED');
          if (!['ADMIN', 'MANAGER', 'STAFF'].includes(user.role)) {
            throw new Error('FORBIDDEN');
          }

          if (user.role === 'STAFF') {
            const userDepartment = String(user.department || '').trim().toLowerCase();
            const existing = existingSnap.data() as IncidentReport;
            const existingDepartment = String(existing.department || '').trim().toLowerCase();
            const incomingDepartment = String(incident.department || '').trim().toLowerCase();

            if (
              !userDepartment ||
              userDepartment !== existingDepartment ||
              incomingDepartment !== existingDepartment
            ) {
              throw new Error('FORBIDDEN_DEPARTMENT');
            }
          }
        }

        transaction.set(incidentRef, incident);

        if (notification?.id) {
          const noteRef = notificationsCollection.doc(notification.id);
          transaction.set(noteRef, notification, { merge: true });
        }

        return { isNew };
      });

      const idx = dbState.incidents.findIndex((item) => item.id === incident.id);
      if (idx >= 0) dbState.incidents[idx] = incident;
      else dbState.incidents.push(incident);
      dbState.incidents = sortIncidentsNewestFirst(dbState.incidents);

      if (notification?.id) {
        const noteIndex = dbState.notifications.findIndex((item) => item.id === notification.id);
        if (noteIndex >= 0) dbState.notifications[noteIndex] = notification;
        else dbState.notifications.unshift(notification);
      }

      dbState.updatedAt = new Date().toISOString();
      broadcastState(transactionResult.isNew ? 'INCIDENT_CREATED' : 'INCIDENT_UPDATED', {
        incidentId: incident.id,
        incidentTitle: incident.title,
        department: incident.department,
      });

      res.json({ success: true, incident, state: dbState });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'UNKNOWN_ERROR';
      const status =
        message === 'UNAUTHORIZED'
          ? 401
          : message === 'FORBIDDEN' || message === 'FORBIDDEN_DEPARTMENT'
            ? 403
            : 500;
      console.error('Lỗi lưu sự cố Firestore:', message);
      res.status(status).json({ success: false, error: message });
    }
  });

  app.delete('/api/incidents/:id', async (req, res) => {
    try {
      await requireAdmin(req);
      const id = req.params.id;
      const batch = adminFirestore.batch();
      batch.delete(incidentsCollection.doc(id));

      const relatedNotes = await notificationsCollection.where('incidentId', '==', id).get();
      relatedNotes.docs.forEach((doc) => batch.delete(doc.ref));
      await batch.commit();

      dbState.incidents = dbState.incidents.filter((item) => item.id !== id);
      dbState.notifications = dbState.notifications.filter((item) => item.incidentId !== id);
      dbState.updatedAt = new Date().toISOString();
      broadcastState('INCIDENT_DELETED', { incidentId: id });
      res.json({ success: true, state: dbState });
    } catch (error) {
      sendAuthError(res, error);
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server MedIncident running on http://0.0.0.0:${PORT}`);
    console.log(`Firestore database: ${databaseId}`);
  });
}

startServer().catch((error) => {
  console.error('Không thể khởi động MedIncident:', error);
  process.exit(1);
});
