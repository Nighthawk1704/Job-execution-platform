#!/usr/bin/env bash
# Self-contained end-to-end test. Starts everything, exercises the system
# including a worker crash, prints results, and tears everything down.
set -u
cd /home/claude/jobexec

export DATABASE_URL="postgresql://postgres@/jobexec?host=/tmp/pgdata"
export HEARTBEAT_TIMEOUT_MS=6000 WORKER_DEAD_AFTER_MS=6000 REAPER_INTERVAL_MS=2000 PORT=4000
export API_URL=http://localhost:4000

PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do kill -9 "$p" 2>/dev/null; done
  pkill -9 -f "packages/server/src/index.ts" 2>/dev/null
  pkill -9 -f "packages/worker/src/index.ts" 2>/dev/null
}
trap cleanup EXIT

# Make sure nothing stale holds the port.
pkill -9 -f "packages/server/src/index.ts" 2>/dev/null
pkill -9 -f "packages/worker/src/index.ts" 2>/dev/null
sleep 1

echo "## reset db"
node --import tsx -e "import {pool} from './packages/server/src/db.ts'; await pool.query('TRUNCATE jobs, workers, job_events CASCADE'); await pool.end();"

echo "## start server"
node --import tsx packages/server/src/index.ts > /tmp/server.log 2>&1 &
PIDS+=($!)
for i in $(seq 1 20); do
  curl -sf localhost:4000/health >/dev/null 2>&1 && break
  sleep 0.5
done
echo "health: $(curl -s localhost:4000/health)"

echo "## submit jobs (varied priority/type)"
curl -s -XPOST localhost:4000/api/jobs -H 'content-type: application/json' -d '{"type":"sleep","payload":{"seconds":3},"priority":1}'   >/dev/null
curl -s -XPOST localhost:4000/api/jobs -H 'content-type: application/json' -d '{"type":"fib","payload":{"n":40},"priority":10}'        >/dev/null
curl -s -XPOST localhost:4000/api/jobs -H 'content-type: application/json' -d '{"type":"flaky","payload":{"seconds":2,"failRate":0.85},"max_attempts":4,"priority":5}' >/dev/null
echo "before: $(curl -s localhost:4000/api/metrics)"

echo "## start two workers"
WORKER_ID=worker-A node --import tsx packages/worker/src/index.ts > /tmp/wA.log 2>&1 &
PIDS+=($!)
WORKER_ID=worker-B node --import tsx packages/worker/src/index.ts > /tmp/wB.log 2>&1 &
PIDS+=($!)

sleep 9
echo "after processing: $(curl -s localhost:4000/api/metrics)"

echo ""
echo "## ===== CRASH TEST ====="
echo "## submit a long job, let a worker grab it, then kill -9 that worker mid-job"
LONG=$(curl -s -XPOST localhost:4000/api/jobs -H 'content-type: application/json' -d '{"type":"sleep","payload":{"seconds":12},"priority":20}')
LONG_ID=$(echo "$LONG" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).id))")
echo "long job id: ${LONG_ID:0:8}"
sleep 3
# find which worker owns it
OWNER=$(curl -s localhost:4000/api/jobs/$LONG_ID | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log((j.job||j).worker_id||'none')})")
echo "owner before crash: $OWNER (status $(curl -s localhost:4000/api/jobs/$LONG_ID | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log((j.job||j).status)})"))"
echo "## KILLING $OWNER with kill -9"
pkill -9 -f "WORKER_ID=$OWNER" 2>/dev/null
pgrep -f "packages/worker" | while read pid; do
  if tr '\0' ' ' < /proc/$pid/environ 2>/dev/null | grep -q "WORKER_ID=$OWNER"; then kill -9 $pid; echo "killed pid $pid ($OWNER)"; fi
done
echo "waiting for reaper to detect stale heartbeat and reclaim..."
sleep 9
echo "after reclaim+reprocess: $(curl -s localhost:4000/api/metrics)"
echo "long job final status: $(curl -s localhost:4000/api/jobs/$LONG_ID | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log((j.job||j).status, 'by', (j.job||j).worker_id)})")"
echo ""
echo "## long job event history:"
curl -s localhost:4000/api/jobs/$LONG_ID | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);(j.events||[]).forEach(e=>console.log('  ',e.kind, JSON.stringify(e.detail)))})"

echo ""
echo "## reaper activity (server log):"
grep reaper /tmp/server.log | tail -5
echo ""
echo "## flaky job retry history (proves retry+backoff):"
FLAKY_ID=$(curl -s 'localhost:4000/api/jobs?limit=200' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const a=JSON.parse(s);const f=a.find(j=>j.type==='flaky');console.log(f?f.id:'')})")
curl -s localhost:4000/api/jobs/$FLAKY_ID | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('  flaky final:', (j.job||j).status, 'attempts', (j.job||j).attempts);(j.events||[]).forEach(e=>console.log('   ',e.kind, JSON.stringify(e.detail)))})"

echo ""
echo "## DONE"