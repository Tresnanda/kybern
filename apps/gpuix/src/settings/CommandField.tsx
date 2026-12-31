// One line for a program and its arguments, as people have it from a guide or a terminal. Kybern splits it; nobody writes "one
// argument per line". What is typed stays as typed while the field is on screen.
import { useRef, useState } from 'react'
import { TextField } from '../kit/Field.tsx'
import { joinCommand, splitCommand } from '../shared/commandLine.ts'

export function CommandField({ program, args, onChange, onSubmit, ...field }: {
  program: string; args: readonly string[]; onChange: (program: string, args: string[]) => void; onSubmit?: () => void
  label: string; placeholder?: string; testId?: string; invalid?: boolean; autoFocus?: boolean; disabled?: boolean
}) {
  const line = program ? joinCommand([program, ...args]) : ''
  const [text, setText] = useState(line)
  const own = useRef(line)
  // A command from elsewhere (a pasted server) replaces the text; one this field made does not.
  if (own.current !== line) { own.current = line; setText(line) }
  return <TextField {...field} mono {...{ spellcheck: false, autocomplete: 'off' }} value={text} width="100%" {...(onSubmit ? { onSubmit } : {})}
    onChange={(next) => {
      const [first = '', ...rest] = splitCommand(next)
      own.current = first ? joinCommand([first, ...rest]) : ''
      setText(next); onChange(first, rest)
    }} />
}
