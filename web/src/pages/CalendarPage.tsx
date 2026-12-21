import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import FullCalendar, { type CalendarRef, type DateSelectInfo, type DatesSetInfo, type EventClickInfo, type EventDropInfo, type EventInput, type EventResizeDoneInfo } from '@fullcalendar/react'
import dayGridPlugin from '@fullcalendar/react/daygrid'
import timeGridPlugin from '@fullcalendar/react/timegrid'
import interactionPlugin from '@fullcalendar/react/interaction'
import breezyTheme from '@fullcalendar/react/themes/breezy'
import koLocale from '@fullcalendar/react/locales/ko'
import '@fullcalendar/react/skeleton.css'
import '@fullcalendar/react/themes/breezy/theme.css'
import '@fullcalendar/react/themes/breezy/palettes/indigo.css'
import './calendar/calendar.css'
import { CalendarDays, Menu as MenuIcon, RefreshCw } from 'lucide-react'
import { Drawer } from '../components/Drawer'
import { api } from '../lib/api'
import { cx, dayjs } from '../lib/format'
import { useStore } from '../lib/store'
import { rt } from '../lib/ws'
import { IconButton, PageHeader, Spinner, toast } from '../components/ui'
import { useIsPhone } from '../lib/useMedia'
import { CalendarSidebar } from './calendar/Sidebar'
import { EventModal, type EventModalState } from './calendar/EventModal'
import type { CalEvent, CalendarInfo, GoogleStatus } from './calendar/types'
import { useLab } from '../lib/labs'

const LS = 'naslack.calendar.'
function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(LS + key)
    return v ? (JSON.parse(v) as T) : fallback
  } catch {
    return fallback
  }
}
function save(key: string, v: unknown) {
  try {
    localStorage.setItem(LS + key, JSON.stringify(v))
  } catch {}
}

const VIEWS = ['dayGridMonth', 'timeGridWeek', 'timeGridDay']

export default function CalendarPage() {
  const navigate = useNavigate()
  const [goalEvents, setGoalEvents] = useState<EventInput[]>([])
  const goalsOn = useLab('goals')
  const users = useStore((s) => s.users)
  const [calendars, setCalendars] = useState<CalendarInfo[]>([])
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(load<string[]>('hidden', [])))
  const [colleagues, setColleagues] = useState<string[]>(() => load<string[]>('colleagues', []))
  const [showInvited, setShowInvited] = useState<boolean>(() => load('invited', true))
  const [range, setRange] = useState<{ start: number; end: number } | null>(null)
  const [events, setEvents] = useState<CalEvent[]>([])
  const [loading, setLoading] = useState(false)
  const [google, setGoogle] = useState<GoogleStatus | null>(null)
  const [modal, setModal] = useState<{ key: number; state: EventModalState } | null>(null)
  const calRef = useRef<CalendarRef>(null)
  const reqId = useRef(0)
  const [params, setParams] = useSearchParams()
  const initialView = useMemo(() => {
    const v = load('view', 'dayGridMonth')
    return VIEWS.includes(v) ? v : 'dayGridMonth'
  }, [])

  // ───────── 데이터 ─────────
  useEffect(() => {
    if (!range) return
    if (!goalsOn) return setGoalEvents([])
    const start = dayjs(range.start).format('YYYY-MM-DD')
    const end = dayjs(range.end).format('YYYY-MM-DD')
    let request = 0
    const refresh = async () => {
      const attempt = ++request
      try {
        const goals = await api.get<{ id: string; title: string; date: string; done: number; startTime?: string; endTime?: string }[]>(`/goals/calendar?start=${start}&end=${end}`)
        if (request === attempt) setGoalEvents(goals.map(g => ({
          id: g.id + '/' + g.date, title: (g.done ? '✓ ' : '◎ ') + g.title,
          start: g.startTime ? g.date + 'T' + g.startTime : g.date,
          end: g.endTime ? g.date + 'T' + g.endTime : undefined, allDay: !g.startTime,
          color: g.done ? '#64748b' : '#087a71', editable: false, extendedProps: { goalId: g.id, occurrence: g.date },
        })))
      } catch (e: any) { if (request === attempt) toast.error(e.message) }
    }
    void refresh()
    const off = rt.on('goals.changed', refresh)
    window.addEventListener('focus', refresh)
    return () => { request++; off(); window.removeEventListener('focus', refresh) }
  }, [range, goalsOn])

  const loadCalendars = useCallback(() => {
    api
      .get<CalendarInfo[]>('/calendars')
      .then(setCalendars)
      .catch((e) => toast.error(e.message))
  }, [])
  const loadGoogle = useCallback(() => {
    api
      .get<GoogleStatus>('/calendar/google/status')
      .then(setGoogle)
      .catch(() => {})
  }, [])

  const loadEvents = useCallback(async () => {
    if (!range || !calendars.length) return
    const id = ++reqId.current
    const p = new URLSearchParams({
      start: String(range.start),
      end: String(range.end),
      calendarIds: calendars
        .filter((c) => !hidden.has(c.id))
        .map((c) => c.id)
        .join(','),
      userIds: colleagues.join(','),
      invited: showInvited ? '1' : '0',
    })
    setLoading(true)
    try {
      const list = await api.get<CalEvent[]>(`/events?${p.toString()}`)
      if (id === reqId.current) setEvents(list)
    } catch (e: any) {
      if (id === reqId.current) toast.error(e.message)
    } finally {
      if (id === reqId.current) setLoading(false)
    }
  }, [range, calendars, hidden, colleagues, showInvited])

  useEffect(() => {
    loadCalendars()
    loadGoogle()
  }, [loadCalendars, loadGoogle])
  useEffect(() => {
    void loadEvents()
  }, [loadEvents])

  useEffect(() => save('hidden', [...hidden]), [hidden])
  useEffect(() => save('colleagues', colleagues), [colleagues])
  useEffect(() => save('invited', showInvited), [showInvited])

  // 실시간: 일정/캘린더 변경 시 다시 불러오기
  const reload = useRef<{ events: () => void; calendars: () => void; google: () => void }>({ events: () => {}, calendars: () => {}, google: () => {} })
  reload.current = { events: () => void loadEvents(), calendars: loadCalendars, google: loadGoogle }
  useEffect(() => {
    let t: number | undefined
    let withCals = false
    const off = rt.on('calendar.changed', (d: { eventId?: string; calendarId?: string; sync?: unknown; error?: string } | null) => {
      if (!d?.eventId) withCals = true
      clearTimeout(t)
      t = window.setTimeout(() => {
        reload.current.events()
        if (withCals) {
          reload.current.calendars()
          reload.current.google()
          withCals = false
        }
      }, 300)
    })
    return () => {
      off()
      clearTimeout(t)
    }
  }, [])

  // ───────── URL 파라미터 (?event=, Google 연결 결과) ─────────
  useEffect(() => {
    const g = params.get('google')
    const ge = params.get('google_error')
    const evId = params.get('event')
    if (g === 'connected') {
      toast.success('Google 캘린더를 연결했습니다. 일정을 가져오는 중입니다…')
      loadGoogle()
      loadCalendars()
    }
    if (ge) toast.error(ge)
    if (g || ge) {
      const n = new URLSearchParams(params)
      n.delete('google')
      n.delete('google_error')
      setParams(n, { replace: true })
      return
    }
    if (evId) {
      api
        .get<CalEvent>(`/events/${encodeURIComponent(evId)}`)
        .then((ev) => {
          setModal({ key: Date.now(), state: { kind: 'view', event: ev } })
          calRef.current?.getApi().gotoDate(new Date(ev.startAt))
        })
        .catch((e) => {
          toast.error(e.message)
          const n = new URLSearchParams(params)
          n.delete('event')
          setParams(n, { replace: true })
        })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params])

  const closeModal = useCallback(() => {
    setModal(null)
    if (params.get('event')) {
      const n = new URLSearchParams(params)
      n.delete('event')
      setParams(n, { replace: true })
    }
  }, [params, setParams])

  // ───────── FullCalendar ─────────
  const fcEvents = useMemo<EventInput[]>(
    () =>
      events.map((ev) => {
        const overlay = ev.overlayUserId ? users[ev.overlayUserId] : undefined
        const color = ev.busy ? '#94a3b8' : overlay ? (overlay.avatarColor ?? '#64748b') : ev.color
        return {
          id: ev.id,
          title: (overlay ? `${overlay.name} · ` : '') + ev.title,
          start: ev.start,
          end: ev.end,
          allDay: ev.allDay,
          color,
          editable: ev.canEdit && !ev.busy,
          className: cx(
            ev.myStatus === 'declined' && 'nc-declined',
            ev.myStatus === 'needs' && 'nc-pending',
            overlay && 'nc-overlay',
            ev.busy && 'nc-busy',
            !ev.canEdit && 'nc-readonly',
          ),
          extendedProps: { ev },
        }
      }),
    [events, users],
  )

  const openCreate = (start: Date, end: Date, allDay: boolean) => setModal({ key: Date.now(), state: { kind: 'create', start, end, allDay } })

  const newEvent = () => {
    const base = calRef.current?.getApi().getDate() ?? new Date()
    const nowD = dayjs()
    const day = dayjs(base).isSame(nowD, 'month') ? nowD : dayjs(base)
    const start = day.hour(Math.min(nowD.hour() + 1, 23)).minute(0).second(0).millisecond(0)
    openCreate(start.toDate(), start.add(1, 'hour').toDate(), false)
  }

  async function onMove(info: EventDropInfo | EventResizeDoneInfo) {
    const ev = info.event.extendedProps.ev as CalEvent
    const s = info.event.start
    if (!s) return info.revert()
    const allDay = info.event.allDay
    if (ev.recurring && allDay !== ev.allDay) {
      info.revert()
      return toast.error('반복 일정의 종일 여부는 일정 편집에서 바꿔 주세요')
    }
    const e = info.event.end
    const body: Record<string, unknown> = allDay
      ? { allDay: true, startAt: dayjs(s).format('YYYY-MM-DD'), endAt: dayjs(e ?? dayjs(s).add(1, 'day').toDate()).format('YYYY-MM-DD') }
      : { allDay: false, startAt: s.getTime(), endAt: (e ?? new Date(s.getTime() + 3600_000)).getTime() }
    if (ev.recurring && ev.occurrenceStart != null) body.occurrenceStart = ev.occurrenceStart
    try {
      await api.patch(`/events/${encodeURIComponent(ev.id)}`, body)
      if (ev.recurring) toast.info('반복 일정 전체가 같은 만큼 이동되었습니다')
      void loadEvents()
    } catch (err: any) {
      info.revert()
      toast.error(err.message)
    }
  }

  const phone = useIsPhone()
  const [side, setSide] = useState(false)
  const sidebar = (
    <CalendarSidebar
      calendars={calendars}
      hidden={hidden}
      onToggle={(id) =>
        setHidden((h) => {
          const n = new Set(h)
          n.has(id) ? n.delete(id) : n.add(id)
          return n
        })
      }
      colleagues={colleagues}
      onColleagues={setColleagues}
      showInvited={showInvited}
      onShowInvited={setShowInvited}
      google={google}
      onNew={() => {
        setSide(false)
        newEvent()
      }}
      onReload={() => {
        loadCalendars()
        void loadEvents()
      }}
      onReloadGoogle={loadGoogle}
    />
  )

  return (
    <>
      <PageHeader
        title="캘린더"
        icon={
          phone ? (
            <button className="p-1.5 -ml-1.5 rounded-md text-slate-600 active:bg-slate-100 flex" title="캘린더 목록 · 새 일정" onClick={() => setSide(true)}>
              <MenuIcon className="w-5 h-5" />
            </button>
          ) : (
            <CalendarDays className="w-5 h-5" />
          )
        }
        actions={
          <>
            {loading && <Spinner className="w-4 h-4" />}
            <IconButton
              title="새로고침"
              onClick={() => {
                loadCalendars()
                void loadEvents()
              }}
            >
              <RefreshCw className="w-4 h-4" />
            </IconButton>
          </>
        }
      />
      <div className="flex-1 flex min-h-0">
        {!phone && sidebar}
        {phone && (
          <Drawer open={side} onClose={() => setSide(false)}>
            {sidebar}
          </Drawer>
        )}
        <div className="flex-1 min-w-0 min-h-0 p-1 md:p-3">
          <FullCalendar
            ref={calRef}
            plugins={[dayGridPlugin, timeGridPlugin, interactionPlugin, breezyTheme]}
            locale={koLocale}
            className="naslack-fc"
            listItemEventInnerClass="nc-list-inner"
            initialView={initialView}
            headerToolbar={phone ? { start: 'prev,next', center: 'title', end: 'dayGridMonth,timeGridDay' } : { start: 'prev,next today', center: 'title', end: 'dayGridMonth,timeGridWeek,timeGridDay' }}
            height="100%"
            selectable
            selectMirror
            editable
            dayMaxEvents
            nowIndicator
            navLinks
            scrollTime="08:00:00"
            eventTimeFormat={{ hour: 'numeric', minute: '2-digit', meridiem: 'short' }}
            events={[...fcEvents, ...goalEvents]}
            datesSet={(info: DatesSetInfo) => {
              save('view', info.view.type)
              setRange((r) => (r && r.start === info.start.getTime() && r.end === info.end.getTime() ? r : { start: info.start.getTime(), end: info.end.getTime() }))
            }}
            select={(info: DateSelectInfo) => {
              openCreate(info.start, info.end, info.allDay)
              calRef.current?.getApi().unselect()
            }}
            eventClick={(info: EventClickInfo) => {
              info.jsEvent.preventDefault()
              const goalId = info.event.extendedProps.goalId
              if (goalId) return navigate('/goals?goal=' + encodeURIComponent(goalId) + '&date=' + encodeURIComponent(info.event.extendedProps.occurrence))
              const ev = info.event.extendedProps.ev as CalEvent
              setModal({ key: Date.now(), state: { kind: 'view', event: ev } })
            }}
            eventDrop={onMove}
            eventResize={onMove}
          />
        </div>
      </div>
      {modal && (
        <EventModal
          key={modal.key}
          state={modal.state}
          calendars={calendars}
          onClose={closeModal}
          onChanged={() => {
            void loadEvents()
          }}
        />
      )}
    </>
  )
}
