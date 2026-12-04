import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Clock, Download, MapPin, RefreshCw, Search, UserCheck } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { supabase } from './lib/supabase';
import './attendance.css';

// Work starts at 08:00 Africa/Lagos. The late rule itself lives in the database
// (clock_in function), so changing a phone's clock cannot change the result.
const TZ = 'Africa/Lagos';

// In the phone app, clock-in is refused until a location has been captured.
// Set to false to go back to "clock in anyway and flag it for review".
const REQUIRE_LOCATION = Capacitor.isNativePlatform();
const LOCATION_WAIT_MS = 30000; // how long to wait for a GPS fix before giving up

const ROLE_LABELS = {
  manager: 'Manager (MD)',
  admin: 'Admin',
  hr: 'HR',
  head_of_sales: 'Head of Sales',
  sales: 'Sales',
  technical_support: 'Technical Support'
};
const roleLabel = role => ROLE_LABELS[role] || role || '—';

// ── Date helpers (all in Lagos time) ────────────────────────────────────────
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (isoDate, n) => {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isWeekend = isoDate => [0, 6].includes(new Date(`${isoDate}T12:00:00Z`).getUTCDay());
const monthBounds = isoDate => {
  const [y, m] = isoDate.split('-').map(Number);
  const first = `${y}-${String(m).padStart(2, '0')}-01`;
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return [first, last];
};
const formatClock = value => value ? new Date(value).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }) : '—';
const formatLongDay = isoDate => new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const formatStamp = value => value
  ? new Date(value).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  : '—';
const formatLate = minutes => {
  const m = Number(minutes) || 0;
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const personName = row => row.full_name || row.email || 'Team member';

// ── Location (used once, at the moment of clock-in) ─────────────────────────
async function reverseGeocode(latitude, longitude) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000); // never hold up clock-in for a slow map lookup
  try {
    const response = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(latitude)}&lon=${encodeURIComponent(longitude)}&zoom=18`,
      { signal: controller.signal }
    );
    if (!response.ok) return '';
    const result = await response.json();
    return String(result.display_name || '').slice(0, 300);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

// Wraps the app's callback-style captureCurrentLocation in a promise that never rejects.
function getLocation(captureCurrentLocation) {
  return new Promise(resolve => {
    if (typeof captureCurrentLocation !== 'function') {
      resolve({ ok: false, reason: 'unavailable', message: '' });
      return;
    }
    captureCurrentLocation(
      coords => resolve({ ok: true, coords }),
      error => resolve({
        ok: false,
        reason: /denied|blocked/i.test(String(error?.message || '')) ? 'denied' : 'unavailable',
        message: String(error?.message || '')
      }),
      { targetAccuracy: 50, maxWaitMs: LOCATION_WAIT_MS }
    );
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Clock-in button (Dashboard heading, next to Refresh)
// ═══════════════════════════════════════════════════════════════════════════
export function ClockInButton({ captureCurrentLocation }) {
  const [state, setState] = useState('loading'); // 'loading' | 'out' | 'in'
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('locating'); // 'locating' | 'saving' (only used while busy)
  const [note, setNote] = useState(null); // { tone, text }
  const noteTimer = useRef(null);

  const showNote = useCallback((tone, text) => {
    setNote({ tone, text });
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), 7000);
  }, []);

  const refreshStatus = useCallback(async () => {
    const { data, error } = await supabase.rpc('my_attendance_today');
    if (error) {
      console.warn('Could not check clock-in status:', error.message);
      setState(current => (current === 'loading' ? 'out' : current));
      return;
    }
    setState(data ? 'in' : 'out');
  }, []);

  useEffect(() => {
    refreshStatus();
    // A tab left open overnight should offer Clock in again the next morning.
    const onVisible = () => { if (document.visibilityState === 'visible') refreshStatus(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refreshStatus);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refreshStatus);
      clearTimeout(noteTimer.current);
    };
  }, [refreshStatus]);

  async function clockIn() {
    if (busy || state !== 'out') return;
    setBusy(true);
    setStage('locating');
    setNote(null);
    const pressedAt = new Date().toISOString();
    try {
      const location = await getLocation(captureCurrentLocation);

      // On the phone app nobody is clocked in until a real location has been found.
      if (!location.ok && REQUIRE_LOCATION) {
        showNote('error', location.reason === 'denied'
          ? 'You are not clocked in yet. Location is blocked, so allow Location for Storhet CRM and press Clock in again.'
          : 'You are not clocked in yet. We could not find your location. Make sure Location is on, move near a window or outdoors, and press Clock in again.');
        return;
      }

      setStage('saving');
      const address = location.ok ? await reverseGeocode(location.coords.latitude, location.coords.longitude) : '';
      const { data, error } = await supabase.rpc('clock_in', {
        p_latitude: location.ok ? location.coords.latitude : null,
        p_longitude: location.ok ? location.coords.longitude : null,
        p_accuracy: location.ok ? (location.coords.accuracy ?? null) : null,
        p_address: address || null,
        p_location_status: location.ok ? 'captured' : location.reason,
        p_platform: Capacitor.getPlatform(),
        p_pressed_at: pressedAt
      });
      if (error) throw error;

      setState('in');
      if (data?.already_clocked_in) showNote('info', 'You have already clocked in today.');
      else if (!location.ok) showNote('warning', 'Clocked in. Your location could not be captured, so this was flagged for review.');
      else showNote('success', 'You are clocked in for today.');
    } catch (error) {
      showNote('error', error?.message || 'Could not clock in. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="clockin-wrap">
      {state === 'in' ? (
        <button type="button" className="secondary-btn clockin-btn is-in" disabled>
          <CheckCircle2 size={15} />Clocked in
        </button>
      ) : (
        <button
          type="button"
          className="primary-btn clockin-btn"
          onClick={clockIn}
          disabled={busy || state === 'loading'}
          aria-busy={busy}
          title="Record that you are at work today"
        >
          <Clock size={15} />{busy ? (stage === 'locating' ? 'Finding your location…' : 'Clocking in…') : 'Clock in'}
        </button>
      )}
      {note && <div className={`clockin-note ${note.tone}`} role="status">{note.text}</div>}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// Attendance page (Admin and MD only)
// ═══════════════════════════════════════════════════════════════════════════
const FILTERS = [
  ['all', 'Everyone'],
  ['on_time', 'On time'],
  ['late', 'Late'],
  ['not_in', 'Not clocked in'],
  ['no_location', 'No location']
];

export function AttendancePage({ ui }) {
  const { PageHeading, StatCard, Pagination, usePagination, downloadCSV } = ui;
  const today = lagosToday();

  const [date, setDate] = useState(today);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [exporting, setExporting] = useState(false);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    const { data, error: rpcError } = await supabase.rpc('attendance_for_date', { p_date: date });
    if (id !== requestId.current) return; // a newer request replaced this one
    if (rpcError) { setError(rpcError.message); setRows([]); }
    else setRows(Array.isArray(data) ? data : []);
    setLoading(false);
  }, [date]);

  useEffect(() => { load(); }, [load]);

  const weekend = isWeekend(date);
  const clockedIn = rows.filter(r => r.clocked_in_at);
  const onTime = clockedIn.filter(r => r.status !== 'late');
  const late = clockedIn.filter(r => r.status === 'late');
  const notIn = rows.filter(r => !r.clocked_in_at);
  const noLocation = clockedIn.filter(r => r.location_status !== 'captured');

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(r => {
      if (filter === 'on_time' && !(r.clocked_in_at && r.status !== 'late')) return false;
      if (filter === 'late' && !(r.clocked_in_at && r.status === 'late')) return false;
      if (filter === 'not_in' && r.clocked_in_at) return false;
      if (filter === 'no_location' && !(r.clocked_in_at && r.location_status !== 'captured')) return false;
      if (needle && !`${r.full_name || ''} ${r.email || ''}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [rows, filter, query]);

  const pg = usePagination(filtered);

  async function exportMonth() {
    setExporting(true);
    setError('');
    const [from, to] = monthBounds(date);
    const { data, error: rpcError } = await supabase.rpc('attendance_range', { p_from: from, p_to: to });
    setExporting(false);
    if (rpcError) { setError(rpcError.message); return; }
    const header = ['Date', 'Name', 'Email', 'Role', 'Clock-in time (Lagos)', 'Status', 'Minutes late', 'Location', 'Address', 'Map link', 'Latitude', 'Longitude', 'Accuracy (m)', 'Device'];
    const csvRows = (data || []).map(r => [
      r.work_date,
      r.full_name || '',
      r.email || '',
      roleLabel(r.role),
      formatClock(r.clocked_in_at),
      r.status === 'late' ? 'Late' : 'On time',
      r.minutes_late ?? 0,
      r.location_status === 'captured' ? 'Captured' : r.location_status === 'denied' ? 'Permission denied' : 'Unavailable',
      r.location_address || '',
      r.location_url || '',
      r.latitude ?? '',
      r.longitude ?? '',
      r.accuracy != null ? Math.round(r.accuracy) : '',
      r.platform || ''
    ]);
    downloadCSV(`attendance-${from.slice(0, 7)}.csv`, header, csvRows);
  }

  return <>
    <PageHeading
      eyebrow="ADMINISTRATION"
      title="Attendance"
      description="Who has clocked in, when, and from where. Work starts at 8:00 AM Lagos time. Only Admin and MD can see this page."
      refresh={false}
    />

    <div className="stats-grid">
      <StatCard label="Clocked in" value={clockedIn.length} hint={`of ${rows.length} active staff`} tone="green" icon={<UserCheck size={15} />} />
      <StatCard label="On time" value={onTime.length} hint="At or before 8:00 AM" tone="blue" icon="✓" />
      <StatCard label="Late" value={late.length} hint="After 8:00 AM" tone="orange" icon="!" />
      <StatCard label={date === today ? 'Not yet in' : 'Not clocked in'} value={weekend ? '—' : notIn.length} hint={weekend ? 'Weekend, not counted' : 'Active staff with no clock-in'} tone="red" icon="!" />
    </div>

    <div className="panel">
      <div className="panel-heading">
        <div>
          <h3>{formatLongDay(date)}</h3>
          <p>{loading ? 'Loading…' : `${filtered.length} of ${rows.length} staff shown`}{noLocation.length > 0 && !loading ? `. ${noLocation.length} clocked in without a location.` : ''}</p>
        </div>
        <div className="att-actions">
          <button type="button" className="secondary-btn" onClick={() => setDate(addDays(date, -1))} aria-label="Previous day">‹ Prev</button>
          <input type="date" value={date} max={today} onChange={e => e.target.value && setDate(e.target.value > today ? today : e.target.value)} aria-label="Choose a date" />
          <button type="button" className="secondary-btn" onClick={() => setDate(addDays(date, 1))} disabled={date >= today} aria-label="Next day">Next ›</button>
          {date !== today && <button type="button" className="secondary-btn" onClick={() => setDate(today)}>Today</button>}
          <button type="button" className="secondary-btn refresh-btn" onClick={load} disabled={loading}>
            <RefreshCw size={15} className={loading ? 'spin' : ''} />Refresh
          </button>
          <button type="button" className="secondary-btn refresh-btn" onClick={exportMonth} disabled={exporting} title="Download every clock-in for this month">
            <Download size={15} />{exporting ? 'Preparing…' : 'Export month'}
          </button>
        </div>
      </div>

      {error && <div className="error-message" role="alert">{error}</div>}

      <div className="att-toolbar">
        <div className="att-seg" role="group" aria-label="Filter attendance">
          {FILTERS.map(([value, label]) => (
            <button key={value} type="button" className={`att-seg-btn${filter === value ? ' is-active' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>
          ))}
        </div>
        <label className="att-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" placeholder="Search name or email" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
      </div>

      {loading && rows.length === 0 ? <div className="empty-state"><p>Loading attendance…</p></div>
        : filtered.length === 0 ? <div className="empty-state"><p>{rows.length === 0 ? 'No active staff found.' : 'No one matches this filter.'}</p></div>
        : <>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Staff</th><th>Role</th><th>Clocked in</th><th>Status</th><th>Location</th><th>Device</th></tr></thead>
              <tbody>
                {pg.items.map(r => {
                  const hasClock = Boolean(r.clocked_in_at);
                  const mapUrl = typeof r.location_url === 'string' && r.location_url.startsWith('https://www.google.com/maps') ? r.location_url : '';
                  return (
                    <tr key={r.user_id}>
                      <td className="att-person"><strong>{personName(r)}</strong>{r.full_name && r.email && <small>{r.email}</small>}</td>
                      <td>{roleLabel(r.role)}</td>
                      <td>{hasClock ? formatClock(r.clocked_in_at) : '—'}</td>
                      <td>
                        {!hasClock
                          ? <span className={`status ${weekend ? 'inactive' : 'overdue'}`}>{weekend ? 'Weekend' : 'Not clocked in'}</span>
                          : r.status === 'late'
                            ? <span className="status overdue">Late by {formatLate(r.minutes_late)}</span>
                            : <span className="status completed">On time</span>}
                      </td>
                      <td>
                        {!hasClock ? '—'
                          : r.location_status === 'captured' ? (
                            <div className="att-loc">
                              <span title={r.location_address || ''}>{r.location_address || `${Number(r.latitude).toFixed(5)}, ${Number(r.longitude).toFixed(5)}`}</span>
                              {mapUrl && <a href={mapUrl} target="_blank" rel="noreferrer" className="field-visit-map-link"><MapPin size={12} />Open map</a>}
                              {r.accuracy != null && <small>Accurate to about {Math.round(r.accuracy)} m</small>}
                            </div>
                          ) : (
                            <span className="status pending">{r.location_status === 'denied' ? 'Permission denied' : 'Not available'}</span>
                          )}
                      </td>
                      <td>{hasClock ? (r.platform === 'android' ? 'Android app' : r.platform === 'ios' ? 'iPhone app' : 'Web') : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pagination pg={pg} />
        </>}
    </div>
  </>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Audit log page (Admin and MD only)
// ═══════════════════════════════════════════════════════════════════════════
const TABLE_LABELS = {
  authorized_users: 'Staff access',
  staff_invitations: 'Staff invitations',
  customer_portal_accounts: 'Customer portal access',
  quotes: 'Quotes',
  invoices: 'Invoices',
  payments: 'Payments',
  customers: 'Customers',
  deals: 'Deals',
  app_settings: 'Workspace settings'
};
const ACTION_LABELS = { created: 'Created', updated: 'Changed', deleted: 'Deleted' };
const AUDIT_LIMIT = 1000;

const showValue = v => v == null || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v);

function AuditDetail({ entry }) {
  if (entry.action === 'updated' && entry.new_data && typeof entry.new_data === 'object') {
    const keys = Object.keys(entry.new_data);
    return (
      <ul className="audit-changes">
        {keys.map(key => (
          <li key={key}><strong>{key}</strong><span>{showValue(entry.old_data?.[key])}</span><span aria-hidden="true">→</span><span>{showValue(entry.new_data[key])}</span></li>
        ))}
      </ul>
    );
  }
  const snapshot = entry.action === 'deleted' ? entry.old_data : entry.new_data;
  return <pre>{snapshot ? JSON.stringify(snapshot, null, 2) : 'No details recorded.'}</pre>;
}

export function AuditLogPage({ ui }) {
  const { PageHeading, Pagination, usePagination, downloadCSV } = ui;
  const today = lagosToday();

  const [from, setFrom] = useState(addDays(today, -7));
  const [to, setTo] = useState(today);
  const [module, setModule] = useState('all');
  const [action, setAction] = useState('all');
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState(null);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    const start = `${from}T00:00:00+01:00`; // Lagos is UTC+1 all year
    const end = `${addDays(to, 1)}T00:00:00+01:00`;
    const { data, error: queryError } = await supabase
      .from('audit_log')
      .select('id, occurred_at, actor_id, actor_email, actor_role, action, table_name, record_id, summary, old_data, new_data')
      .gte('occurred_at', start)
      .lt('occurred_at', end)
      .order('occurred_at', { ascending: false })
      .limit(AUDIT_LIMIT);
    if (id !== requestId.current) return;
    if (queryError) { setError(queryError.message); setEntries([]); }
    else setEntries(data || []);
    setLoading(false);
  }, [from, to]);

  useEffect(() => { load(); }, [load]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter(e => {
      if (module !== 'all' && e.table_name !== module) return false;
      if (action !== 'all' && e.action !== action) return false;
      if (needle && !`${e.actor_email || ''} ${e.summary || ''} ${e.record_id || ''}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [entries, module, action, query]);

  const pg = usePagination(filtered);

  function exportCsv() {
    const header = ['When (Lagos)', 'Who', 'Role', 'Action', 'Area', 'Record ID', 'What happened'];
    downloadCSV(
      `audit-log-${from}-to-${to}.csv`,
      header,
      filtered.map(e => [formatStamp(e.occurred_at), e.actor_email || 'System', roleLabel(e.actor_role), ACTION_LABELS[e.action] || e.action, TABLE_LABELS[e.table_name] || e.table_name, e.record_id || '', e.summary || ''])
    );
  }

  return <>
    <PageHeading
      eyebrow="ADMINISTRATION"
      title="Audit log"
      description="Sensitive actions only: access and role changes, approvals, deletions, value changes and settings. Entries cannot be edited or removed."
      refresh={false}
    />

    <div className="panel">
      <div className="panel-heading">
        <div>
          <h3>Activity</h3>
          <p>{loading ? 'Loading…' : `${filtered.length} entr${filtered.length === 1 ? 'y' : 'ies'} shown`}{entries.length >= AUDIT_LIMIT ? `. Showing the latest ${AUDIT_LIMIT.toLocaleString()}; narrow the dates to see older ones.` : ''}</p>
        </div>
        <div className="att-actions">
          <button type="button" className="secondary-btn refresh-btn" onClick={load} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />Refresh</button>
          <button type="button" className="secondary-btn refresh-btn" onClick={exportCsv} disabled={filtered.length === 0}><Download size={15} />Export CSV</button>
        </div>
      </div>

      {error && <div className="error-message" role="alert">{error}</div>}

      <div className="att-toolbar audit-filters">
        <label>From<input type="date" value={from} max={to} onChange={e => e.target.value && setFrom(e.target.value)} /></label>
        <label>To<input type="date" value={to} min={from} max={today} onChange={e => e.target.value && setTo(e.target.value > today ? today : e.target.value)} /></label>
        <label>Area
          <select value={module} onChange={e => setModule(e.target.value)}>
            <option value="all">All areas</option>
            {Object.entries(TABLE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>Action
          <select value={action} onChange={e => setAction(e.target.value)}>
            <option value="all">All actions</option>
            {Object.entries(ACTION_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="att-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" placeholder="Search person or details" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
      </div>

      {loading && entries.length === 0 ? <div className="empty-state"><p>Loading the audit log…</p></div>
        : filtered.length === 0 ? <div className="empty-state"><p>No sensitive actions were recorded for these filters.</p></div>
        : <>
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Area</th><th>What happened</th></tr></thead>
              <tbody>
                {pg.items.map(e => {
                  const open = openId === e.id;
                  return (
                    <Fragment key={e.id}>
                      <tr className="audit-row" onClick={() => setOpenId(open ? null : e.id)}>
                        <td>{formatStamp(e.occurred_at)}</td>
                        <td className="att-person"><strong>{e.actor_email || 'System'}</strong>{e.actor_role && <small>{roleLabel(e.actor_role)}</small>}</td>
                        <td><span className={`status ${e.action === 'deleted' ? 'overdue' : e.action === 'created' ? 'completed' : 'pending'}`}>{ACTION_LABELS[e.action] || e.action}</span></td>
                        <td>{TABLE_LABELS[e.table_name] || e.table_name}</td>
                        <td className="audit-summary">
                          <button type="button" className="audit-toggle" aria-expanded={open} onClick={ev => { ev.stopPropagation(); setOpenId(open ? null : e.id); }}>
                            {e.summary || 'No summary'}
                          </button>
                        </td>
                      </tr>
                      {open && <tr className="audit-detail"><td colSpan={5}><AuditDetail entry={e} /></td></tr>}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pagination pg={pg} />
        </>}
    </div>
  </>;
}