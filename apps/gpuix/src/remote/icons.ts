import { ArrowLeft01Icon, Camera01Icon, ComputerIcon, Layers01Icon, Location01Icon, PictureInPictureOnIcon, PowerIcon, ScreenRotationIcon, SmartPhone01Icon, SquareLock01Icon, TextFontIcon, UniversalAccessIcon, VolumeHighIcon, VolumeOffIcon } from '@hugeicons/core-free-icons'
import { glyph } from '../icons.tsx'

export const REMOTE_ICONS = {
  desktop: glyph(ComputerIcon), phone: glyph(SmartPhone01Icon), sound: glyph(VolumeHighIcon), muted: glyph(VolumeOffIcon),
  screenshot: glyph(Camera01Icon), rotate: glyph(ScreenRotationIcon), back: glyph(ArrowLeft01Icon), recents: glyph(Layers01Icon), float: glyph(PictureInPictureOnIcon), power: glyph(PowerIcon),
  text: glyph(TextFontIcon), access: glyph(UniversalAccessIcon), place: glyph(Location01Icon), permissions: glyph(SquareLock01Icon),
}
