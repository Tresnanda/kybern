// Every catalog component's mobile renderer, registered with the node dispatcher (`Node.tsx`).
import { Chart } from "./chart";
import { Image, Item, List, Meter, Progress, RowElement, Stat, Step, Steps, Table, Timeline } from "./data";
import { Drawing, Shape } from "./drawing";
import { Button, Checkbox, Choice, NumberField, Segmented, Select, Slider, Switch, TextField } from "./inputs";
import { Card, Details, Divider, Grid, Spacer, Stack, Tab, Tabs } from "./layout";
import { registerUiComponents, type UiComponent } from "./Node";
import { Commit, Diff, File, Note, Pr, Task, Terminal, Thread } from "./project";
import { Badge, Callout, Code, Heading, Icon, Kbd, Text } from "./text";

export const UI_RENDERERS: Record<string, UiComponent> = {
  Stack, Grid, Card, Divider, Spacer, Tabs, Tab, Details,
  Text, Heading, Badge, Icon, Kbd, Code, Callout,
  Stat, Table, Row: RowElement, Cell: RowElement, List, Item, Progress, Meter, Chart, Timeline, Event: RowElement, Steps, Step, Image,
  Drawing, Line: Shape, Rect: Shape, Circle: Shape, Path: Shape, Polyline: Shape, Polygon: Shape, Ellipse: Shape, Label: Shape, Group: Shape,
  Button, Slider, Switch, Checkbox, Segmented, Select, TextField, NumberField, Choice,
  File, Diff, Commit, Pr, Task, Note, Thread, Terminal,
};
registerUiComponents(UI_RENDERERS);

export { UiChildren, UiNodeView } from "./Node";
