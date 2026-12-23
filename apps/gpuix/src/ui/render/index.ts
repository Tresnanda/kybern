// Every catalog component's GPUIX renderer, registered with the node dispatcher (`Node.tsx`).
import { Chart } from './chart.tsx'
import { Badge, Callout, Code, Heading, Icon, Kbd, Text } from './text.tsx'
import { Item, List, Meter, Progress, RowElement, Stat, Step, Steps, Timeline } from './data.tsx'
import { Drawing, Shape } from './drawing.tsx'
import { Gallery, Image } from './gallery.tsx'
import { Frame } from './frame.tsx'
import { Button, Checkbox, Choice, NumberField, Segmented, Select, Slider, Switch, TextField } from './inputs.tsx'
import { asRow, Details } from './groups.tsx'
import { Card, Divider, Grid, Spacer, Stack, Tab, Tabs } from './layout.tsx'
import { registerUiComponents, type UiComponent } from './Node.tsx'
import { QrCode } from './qr.tsx'
import { Table } from './table.tsx'
import { Commit, Diff, File, Note, Pr, Task, Terminal, Thread } from './project.tsx'

export const UI_RENDERERS: Record<string, UiComponent> = {
  Stack, Grid, Card, Divider, Spacer, Tabs, Tab, Details,
  Text, Heading, Badge, Icon, Kbd, Code, Callout,
  Stat, Table, Row: RowElement, Cell: RowElement, List, Item, Progress, Meter, Chart, Timeline, Event: RowElement, Steps, Step, Image, Gallery, QrCode,
  Drawing, Line: Shape, Rect: Shape, Circle: Shape, Path: Shape, Polyline: Shape, Polygon: Shape, Ellipse: Shape, Label: Shape, Group: Shape,
  Frame,
  Button, Slider, Switch, Checkbox, Segmented, Select, TextField, NumberField, Choice,
  File: asRow(File), Diff: asRow(Diff), Commit: asRow(Commit), Pr: asRow(Pr), Task: asRow(Task), Note: asRow(Note), Thread: asRow(Thread), Terminal: asRow(Terminal),
}
registerUiComponents(UI_RENDERERS)

export { UiChildren, UiNodeView } from './Node.tsx'
