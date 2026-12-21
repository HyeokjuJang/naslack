import FullCalendar, { type EventDropInfo, type EventResizeDoneInfo } from '@fullcalendar/react'
import timeGrid from '@fullcalendar/react/timegrid'
import interaction from '@fullcalendar/react/interaction'
import breezy from '@fullcalendar/react/themes/breezy'
import ko from '@fullcalendar/react/locales/ko'
import '@fullcalendar/react/skeleton.css'
import '@fullcalendar/react/themes/breezy/theme.css'
import '@fullcalendar/react/themes/breezy/palettes/indigo.css'
import { dayjs } from '../../lib/format'
import { occursOn, type Goal, type Draft } from './model'

export function TimeBlocks({
  day,
  goals,
  busy,
  add,
  open,
  move,
}: {
  day: string
  goals: Goal[]
  busy: boolean
  add: (patch: Partial<Draft>) => void
  open: (g: Goal) => void
  move: (g: Goal, patch: Partial<Draft>) => Promise<boolean>
}) {
  async function onMove(info: EventDropInfo | EventResizeDoneInfo) {
    const start = info.event.start,
      end = info.event.end
    const g = goals.find((g) => g.id === info.event.id)
    if (!g || !start || (!info.event.allDay && (!end || !dayjs(end).isSame(start, 'day')))) return info.revert()
    if (
      !(await move(g, {
        date: dayjs(start).format('YYYY-MM-DD'),
        startTime: info.event.allDay ? null : dayjs(start).format('HH:mm'),
        endTime: info.event.allDay ? null : dayjs(end!).format('HH:mm'),
      }))
    )
      info.revert()
  }
  return (
    <div className="flex-1 min-h-0 p-2">
      <FullCalendar
        key={day}
        plugins={[timeGrid, interaction, breezy]}
        initialDate={day}
        initialView="timeGridDay"
        locale={ko}
        height="100%"
        headerToolbar={false}
        selectable
        selectMirror
        nowIndicator
        scrollTime="08:00:00"
        events={goals
          .filter((g) => g.horizon === 'day' && occursOn(g, day))
          .map((g) => ({
            id: g.id,
            title: g.title,
            start: g.startTime ? day + 'T' + g.startTime : day,
            end: g.endTime ? day + 'T' + g.endTime : undefined,
            allDay: !g.startTime,
            editable: !busy && (!g.repeatRule || g.repeatRule === 'none'),
            color: '#087a71',
          }))}
        select={(info) => {
          const end = dayjs(info.end)
          if (!info.allDay && !end.isSame(info.start, 'day')) return
          add({
            date: day,
            startTime: info.allDay ? null : dayjs(info.start).format('HH:mm'),
            endTime: info.allDay ? null : end.format('HH:mm'),
          })
          info.view.calendar.unselect()
        }}
        eventClick={(info) => {
          const g = goals.find((g) => g.id === info.event.id)
          if (g) open(g)
        }}
        eventDrop={onMove}
        eventResize={onMove}
      />
    </div>
  )
}
