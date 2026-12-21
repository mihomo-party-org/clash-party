import {
  Modal,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Button,
  Input,
  Switch
} from '@heroui/react'
import React, { useState } from 'react'
import { mihomoHotReloadConfig } from '@renderer/utils/ipc'
import { toast } from '@renderer/components/base/toast'
import { useTranslation } from 'react-i18next'
import SettingItem from '../base/base-setting-item'

interface Props {
  item: IOverrideItem
  updateOverrideItem: (item: IOverrideItem) => Promise<void>
  onClose: () => void
}
const EditInfoModal: React.FC<Props> = (props) => {
  const { item, updateOverrideItem, onClose } = props
  const [values, setValues] = useState(item)
  const [saving, setSaving] = useState(false)
  const { t } = useTranslation()

  const onSave = async (): Promise<void> => {
    setSaving(true)
    try {
      await updateOverrideItem(values)
      // Of these fields only the global switch changes the generated config. The name does
      // not, and a new URL is only used the next time the override is downloaded. A hot
      // reload can take several seconds, so skip it otherwise (#2366).
      if (Boolean(values.global) !== Boolean(item.global)) await mihomoHotReloadConfig()
      onClose()
    } catch (e) {
      toast.error(String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      backdrop="blur"
      classNames={{ backdrop: 'top-[48px]' }}
      hideCloseButton
      isOpen={true}
      onOpenChange={onClose}
      scrollBehavior="inside"
    >
      <ModalContent>
        <ModalHeader className="flex app-drag">{t('override.editInfo.title')}</ModalHeader>
        <ModalBody>
          <SettingItem title={t('override.editInfo.name')}>
            <Input
              size="sm"
              className="w-50"
              value={values.name}
              onValueChange={(v) => {
                setValues({ ...values, name: v })
              }}
            />
          </SettingItem>
          {values.type === 'remote' && (
            <SettingItem title={t('override.editInfo.url')}>
              <Input
                size="sm"
                className="w-50"
                value={values.url}
                onValueChange={(v) => {
                  setValues({ ...values, url: v })
                }}
              />
            </SettingItem>
          )}
          <SettingItem title={t('override.editInfo.global')}>
            <Switch
              size="sm"
              isSelected={values.global}
              onValueChange={(v) => {
                setValues({ ...values, global: v })
              }}
            />
          </SettingItem>
        </ModalBody>
        <ModalFooter>
          <Button size="sm" variant="light" onPress={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" color="primary" isLoading={saving} onPress={onSave}>
            {t('common.save')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}

export default EditInfoModal
