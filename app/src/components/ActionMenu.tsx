import type { ReactNode } from 'react'
import { DropdownMenu } from 'radix-ui'
import { EllipsisIcon } from 'lucide-react'

export default function ActionMenu({ label, children }: { label: string; children: ReactNode }) {
  return <DropdownMenu.Root modal={false}>
    <DropdownMenu.Trigger className="quiet-icon" aria-label={label}><EllipsisIcon aria-hidden /></DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content className="app-menu" align="end" sideOffset={8}>
      {children}
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>
}
export const MenuItem = DropdownMenu.Item
export const MenuLabel = DropdownMenu.Label
export const MenuSeparator = DropdownMenu.Separator
export const MenuCheckbox = DropdownMenu.CheckboxItem
