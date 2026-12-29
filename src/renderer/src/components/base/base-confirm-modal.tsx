import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter, Button } from '@heroui/react'
import React from 'react'
import { useTranslation } from 'react-i18next'

interface Props {
  title: string
  content: string
  onCancel: () => void
  onConfirm: () => void
  isOpen: boolean
  cancelText?: string
  confirmText?: string
  isLoading?: boolean
  detail?: string
  confirmColor?: 'danger' | 'primary'
  autoFocusCancel?: boolean
}

const BaseConfirmModal: React.FC<Props> = (props) => {
  const { t } = useTranslation()
  const {
    title,
    content,
    onCancel,
    onConfirm,
    isOpen,
    cancelText,
    confirmText,
    isLoading,
    detail,
    confirmColor = 'danger',
    autoFocusCancel
  } = props

  return (
    <Modal
      backdrop="blur"
      classNames={{ backdrop: 'top-[48px]' }}
      hideCloseButton
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open && !isLoading) onCancel()
      }}
    >
      <ModalContent>
        <ModalHeader className="flex app-drag">{title}</ModalHeader>
        <ModalBody>
          <p>{content}</p>
          {detail !== undefined && (
            <pre className="rounded-medium bg-default-100 px-3 py-2 text-xs font-mono break-all whitespace-pre-wrap">
              {detail}
            </pre>
          )}
        </ModalBody>
        <ModalFooter>
          <Button
            size="sm"
            variant="light"
            isDisabled={isLoading}
            autoFocus={autoFocusCancel}
            onPress={onCancel}
          >
            {cancelText ?? t('common.cancel')}
          </Button>
          <Button size="sm" color={confirmColor} isLoading={isLoading} onPress={onConfirm}>
            {confirmText ?? t('common.confirm')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}

export default BaseConfirmModal
