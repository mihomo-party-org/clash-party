import { cn, Divider } from '@heroui/react'
import React from 'react'

interface Props {
  title: React.ReactNode
  actions?: React.ReactNode
  children?: React.ReactNode
  divider?: boolean
  multiline?: boolean
}

const SettingItem: React.FC<Props> = (props) => {
  const { title, actions, children, divider = false, multiline = false } = props

  return (
    <>
      <div
        className={cn(
          'select-text w-full flex justify-between',
          multiline ? 'min-h-8 shrink-0 items-start gap-4' : 'h-8'
        )}
      >
        <div className="h-full flex items-center">
          <h4 className="h-full text-md leading-8 whitespace-nowrap">{title}</h4>
          <div>{actions}</div>
        </div>
        {children}
      </div>
      {divider && <Divider className="my-2" />}
    </>
  )
}

export default SettingItem
