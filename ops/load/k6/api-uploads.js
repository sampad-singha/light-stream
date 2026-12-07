// Load test: Main's upload calls (ADR 027 §5, docs/load-testing.md). Each iteration is one
// upload as Main and a browser make it: create (POST /uploads), the browser's PUT to the
// presigned URL, complete (POST /uploads/{id}/complete). RATE iterations per second, so the
// API sees 2 × RATE requests per second (create + complete). The first run is a recorded
// baseline, not pass/fail: the p95 target (300 ms) is reported, not enforced.
//
// Run through ops/load/run.ts (it starts the load stack and signs the token):
//   npm run load -- api-uploads
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const API = __ENV.API_URL; // e.g. http://api:3000/internal/v1
const TOKEN = __ENV.SERVICE_TOKEN; // signed by run.ts, as Main would
const RATE = Number(__ENV.RATE || 25); // iterations/s: 25 → 50 API requests/s
const DURATION = __ENV.DURATION || '3m';

const createLatency = new Trend('create_upload_ms', true);
const completeLatency = new Trend('complete_upload_ms', true);
const failures = new Counter('upload_failures');

const PDF =
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n';

export const options = {
  scenarios: {
    uploads: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: RATE * 2,
      maxVUs: RATE * 10,
    },
  },
  // Reported, not enforced: the first run records the baseline.
  thresholds: {
    create_upload_ms: [{ threshold: 'p(95)<300', abortOnFail: false }],
    complete_upload_ms: [{ threshold: 'p(95)<300', abortOnFail: false }],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const headers = (extra = {}) => ({
  Authorization: `Bearer ${TOKEN}`,
  'Content-Type': 'application/json',
  ...extra,
});

export default function () {
  const created = http.post(
    `${API}/uploads`,
    JSON.stringify({
      assetType: 'document',
      fileName: 'load.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
    }),
    {
      headers: headers({
        'Idempotency-Key': `load-${__VU}-${__ITER}-${Date.now()}`,
      }),
      tags: { name: 'createUpload' },
    },
  );
  createLatency.add(created.timings.duration);
  if (!check(created, { 'create 201': (r) => r.status === 201 })) {
    failures.add(1);
    return;
  }
  const body = created.json();
  const put = http.put(body.upload.url, PDF, {
    headers: body.upload.headers,
    tags: { name: 'storagePut' },
  });
  if (!check(put, { 'put 200': (r) => r.status === 200 })) {
    failures.add(1);
    return;
  }
  const completed = http.post(
    `${API}/uploads/${body.uploadId}/complete`,
    null,
    {
      headers: headers(),
      tags: { name: 'completeUpload' },
    },
  );
  completeLatency.add(completed.timings.duration);
  if (!check(completed, { 'complete 200': (r) => r.status === 200 }))
    failures.add(1);
}

export function handleSummary(data) {
  return { '/results/api-uploads.json': JSON.stringify(data, null, 2) };
}
