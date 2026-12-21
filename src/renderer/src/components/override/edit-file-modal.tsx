import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, Button } from '@heroui/react'
import { toast } from '@renderer/components/base/toast'
import React, { useEffect, useState } from 'react'
import { getOverride, mihomoHotReloadConfig, setOverride } from '@renderer/utils/ipc'
import { useTranslation } from 'react-i18next'
import { BaseEditor } from '../base/base-editor'

interface Props {
  id: string
  language: 'javascript' | 'yaml'
  // Whether the running config uses this override (global, or listed by the current profile)
  inUse: boolean
  onClose: () => void
}
const EditFileModal: React.FC<Props> = (props) => {
  const { id, language, inUse, onClose } = props
  const [currData, setCurrData] = useState('')
  const [saving, setSaving] = useState(false)
  const { t } = useTranslation()

  useEffect(() => {
    const loadContent = async (): Promise<void> => {
      setCurrData(await getOverride(id, language === 'javascript' ? 'js' : 'yaml'))
    }
    loadContent()
  }, [id, language])

  return (
    <Modal
      backdrop="blur"
      classNames={{ backdrop: 'top-[48px]' }}
      size="5xl"
      hideCloseButton
      isOpen={true}
      onOpenChange={onClose}
      scrollBehavior="inside"
    >
      <ModalContent className="h-full w-[calc(100%-100px)]">
        <ModalHeader className="flex pb-0 app-drag">
          {t('override.editFile.title', {
            type:
              language === 'javascript'
                ? t('override.editFile.script')
                : t('override.editFile.config')
          })}
        </ModalHeader>
        <ModalBody className="h-full">
          <BaseEditor
            language={language}
            value={currData}
            onChange={(value) => setCurrData(value)}
          />
        </ModalBody>
        <ModalFooter className="pt-0">
          <Button size="sm" variant="light" onPress={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            color="primary"
            isLoading={saving}
            onPress={async () => {
              setSaving(true)
              try {
                await setOverride(id, language === 'javascript' ? 'js' : 'yaml', currData)
                // A hot reload can take several seconds; it only matters when the running
                // config uses this override (#2366).
                if (inUse) await mihomoHotReloadConfig()
                onClose()
              } catch (e) {
                toast.error(String(e))
              } finally {
                setSaving(false)
              }
            }}
          >
            {t('common.confirm')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}

export default EditFileModal
