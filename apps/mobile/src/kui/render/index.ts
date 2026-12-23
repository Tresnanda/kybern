// Every catalog component's mobile renderer, registered with the node dispatcher (`Node.tsx`).
import { Chart } from "./chart";
import { Item, List, Meter, Progress, RowElement, Stat, Step, Steps, Table, Timeline } from "./data";
import { Drawing, Shape } from "./drawing";
import { Frame, setOfFrames } from "./frame";
import { Gallery, Image } from "./gallery";
import { Button, Checkbox, Choice, NumberField, Segmented, Select, Switch, TextField } from "./inputs";
import { Card, Details, DetailsList, Divider, Figures, Grid, LooseRow, Spacer, Stack, Tab, Tabs } from "./layout";
import { registerUiComponents, type UiComponent } from "./Node";
import { Project, ProjectList } from "./project";
import { QrCode } from "./qr";
import { Slider } from "./slider";
import { Badge, Callout, Code, Heading, Icon, Kbd, Text } from "./text";

export const UI_RENDERERS: Record<string, UiComponent> = {
  // Phones side by side take turns in a strip (`frame.tsx`).
  Stack: setOfFrames(Stack), Grid: setOfFrames(Grid), Card, Divider, Spacer, Tabs, Tab, Details,
  Text, Heading, Badge, Icon, Kbd, Code, Callout,
  Stat, Table, Row: LooseRow, Cell: RowElement, List, Item, Progress, Meter, Chart, Timeline, Event: RowElement, Steps, Step, Image, Gallery, QrCode,
  Frame, Drawing, Line: Shape, Rect: Shape, Circle: Shape, Path: Shape, Polyline: Shape, Polygon: Shape, Ellipse: Shape, Label: Shape, Group: Shape,
  Button, Slider, Switch, Checkbox, Segmented, Select, TextField, NumberField, Choice,
  File: Project, Diff: Project, Commit: Project, Pr: Project, Task: Project, Note: Project, Thread: Project, Terminal: Project,
};
registerUiComponents(UI_RENDERERS, { rows: ProjectList, details: DetailsList, figures: Figures });

export { ArrivalContext, Column } from "./Node";
