import { Button, cn, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger } from '@heroui/react'
import React from 'react'
import { useTranslation } from 'react-i18next'
import { FaPlus } from 'react-icons/fa6'
import { IoMdArrowDown, IoMdArrowUp } from 'react-icons/io'
import { MdDeleteForever } from 'react-icons/md'
import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import SettingItem from '../base/base-setting-item'

export const SELF_RULE_SOURCE = '__self__'

interface Props {
  profileId?: string
  profileName?: string
  value?: string[]
  className?: string
  onChange: (next: string[] | undefined) => void
}

export function sanitizeRuleSources(
  sources: string[] | undefined,
  selfId: string | undefined,
  items?: IProfileItem[]
): string[] | undefined {
  if (!Array.isArray(sources) || sources.length === 0) return undefined
  const effectiveSelf = selfId || SELF_RULE_SOURCE
  const validSet =
    Array.isArray(items) && items.length > 0
      ? new Set([...items.map((i) => i.id), effectiveSelf])
      : null
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const raw of sources) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const id = trimmed === SELF_RULE_SOURCE ? effectiveSelf : trimmed
    if (seen.has(id)) continue
    if (validSet && !validSet.has(id)) continue
    seen.add(id)
    cleaned.push(id)
  }
  if (cleaned.length === 0) return undefined
  if (cleaned.length === 1 && cleaned[0] === effectiveSelf) return undefined
  return cleaned
}

const RuleSourcesField: React.FC<Props> = ({
  profileId,
  profileName,
  value,
  className,
  onChange
}) => {
  const { t } = useTranslation()
  const { profileConfig } = useProfileConfig()
  const profileItems = profileConfig?.items ?? []
  const effectiveSelfId = profileId || SELF_RULE_SOURCE
  const selectedIds = (value ?? []).map((id) => (id === SELF_RULE_SOURCE ? effectiveSelfId : id))

  const selfEntry: { id: string; name: string } = {
    id: effectiveSelfId,
    name: profileName?.trim() || t('profiles.editInfo.ruleSources.self')
  }
  const allEntries: Array<{ id: string; name: string; hasNestedSources?: boolean }> = [
    ...(profileItems.some((item) => item.id === effectiveSelfId) ? [] : [selfEntry]),
    ...profileItems.map((item) => ({
      id: item.id,
      name: item.name,
      hasNestedSources: Boolean(item.ruleSources?.length)
    }))
  ]

  const availableItems = allEntries.filter(
    (candidate) =>
      !selectedIds.includes(candidate.id) &&
      (candidate.id === effectiveSelfId || !candidate.hasNestedSources)
  )

  const formatLabel = (candidate: { id: string; name: string }): string => {
    if (candidate.id === effectiveSelfId) {
      const baseName = profileName?.trim() || candidate.name
      const selfTag = t('profiles.editInfo.ruleSources.self')
      return baseName === selfTag ? selfTag : `${baseName} (${selfTag})`
    }
    return candidate.name
  }

  const addItem = (selectedKey: string): void => {
    if (selectedIds.length === 0 && selectedKey !== effectiveSelfId) {
      onChange([selectedKey, effectiveSelfId])
      return
    }
    onChange([...selectedIds, selectedKey])
  }

  const moveItem = (index: number, delta: -1 | 1): void => {
    const target = index + delta
    if (target < 0 || target >= selectedIds.length) return
    const next = [...selectedIds]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    onChange(next)
  }

  const removeItem = (id: string): void => {
    const next = selectedIds.filter((entry) => entry !== id)
    onChange(next.length > 0 ? next : undefined)
  }

  return (
    <SettingItem title={t('profiles.editInfo.ruleSources.title')} multiline>
      <div className={cn(className)}>
        {selectedIds.map((id, index) => {
          const target = allEntries.find((entry) => entry.id === id)
          if (!target) return null
          return (
            <div className="flex mb-2 items-center" key={id}>
              <Button
                disabled
                fullWidth
                variant="flat"
                size="sm"
                className="h-auto min-h-8 min-w-0 flex-1 whitespace-normal break-words py-1"
              >
                {formatLabel(target)}
              </Button>
              <Button
                isIconOnly
                variant="flat"
                className="ml-1"
                size="sm"
                isDisabled={index === 0}
                aria-label={t('profiles.editInfo.ruleSources.moveUp')}
                onPress={() => moveItem(index, -1)}
              >
                <IoMdArrowUp className="text-base" />
              </Button>
              <Button
                isIconOnly
                variant="flat"
                className="ml-1"
                size="sm"
                isDisabled={index === selectedIds.length - 1}
                aria-label={t('profiles.editInfo.ruleSources.moveDown')}
                onPress={() => moveItem(index, 1)}
              >
                <IoMdArrowDown className="text-base" />
              </Button>
              <Button
                color="warning"
                variant="flat"
                className="ml-1"
                size="sm"
                aria-label={t('common.delete')}
                onPress={() => removeItem(id)}
              >
                <MdDeleteForever className="text-lg" />
              </Button>
            </div>
          )
        })}
        <Dropdown>
          <DropdownTrigger>
            <Button
              fullWidth
              size="sm"
              variant="flat"
              color="default"
              aria-label={t('profiles.editInfo.ruleSources.add')}
            >
              <FaPlus />
            </Button>
          </DropdownTrigger>
          <DropdownMenu
            emptyContent={t('profiles.editInfo.ruleSources.noAvailable')}
            onAction={(key) => {
              addItem(key.toString())
            }}
          >
            {availableItems.map((candidate) => (
              <DropdownItem key={candidate.id}>{formatLabel(candidate)}</DropdownItem>
            ))}
          </DropdownMenu>
        </Dropdown>
      </div>
    </SettingItem>
  )
}

export default RuleSourcesField
