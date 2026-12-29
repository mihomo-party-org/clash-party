import {
  Button,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader
} from '@heroui/react'
import { submitUiPrompt } from '@renderer/utils/ipc'
import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import BaseConfirmModal from './base-confirm-modal'

type ActiveUiPrompt = Exclude<IUiPrompt, { cancelled: true }>

const cancelValue = (kind: IUiPromptPayload['kind']): false | null =>
  kind === 'confirm' ? false : null

const UiPromptModal: React.FC = () => {
  const { t } = useTranslation()
  const [prompt, setPrompt] = useState<ActiveUiPrompt | null>(null)
  const [password, setPassword] = useState('')
  const promptRef = useRef<ActiveUiPrompt | null>(null)

  useEffect(() => {
    const unsubscribe = window.electron.ipcRenderer.on('uiPrompt', (_event, payload) => {
      const next = payload as IUiPrompt | undefined
      if (!next?.requestId) return
      const current = promptRef.current
      if (next.cancelled) {
        if (current?.requestId === next.requestId) {
          promptRef.current = null
          setPassword('')
          setPrompt(null)
        }
        return
      }
      if (current && current.requestId !== next.requestId) {
        void submitUiPrompt(current.requestId, cancelValue(current.kind))
      }
      promptRef.current = next
      setPassword('')
      setPrompt(next)
    })

    return () => {
      unsubscribe()
      if (promptRef.current) {
        const current = promptRef.current
        promptRef.current = null
        void submitUiPrompt(current.requestId, cancelValue(current.kind))
      }
    }
  }, [])

  if (!prompt) return null

  const settle = (value: UiPromptResponse): void => {
    const current = promptRef.current
    promptRef.current = null
    setPassword('')
    setPrompt(null)
    if (current) void submitUiPrompt(current.requestId, value)
  }

  if (prompt.kind === 'confirm') {
    return (
      <BaseConfirmModal
        isOpen={true}
        title={prompt.title}
        content={prompt.message}
        detail={prompt.detail}
        confirmColor="danger"
        autoFocusCancel
        onCancel={() => settle(false)}
        onConfirm={() => settle(true)}
      />
    )
  }

  return (
    <Modal
      backdrop="blur"
      classNames={{ backdrop: 'top-[48px]' }}
      size="md"
      hideCloseButton
      isOpen={true}
      onOpenChange={(open) => {
        if (!open) settle(null)
      }}
    >
      <ModalContent>
        <ModalHeader className="flex pb-0 app-drag">{t('tun.linux.sudo.title')}</ModalHeader>
        <ModalBody className="gap-3">
          <p className="text-sm text-foreground-600">{t('tun.linux.sudo.description')}</p>
          <pre className="rounded-medium bg-default-100 px-3 py-2 text-xs font-mono break-all whitespace-pre-wrap">
            {prompt.command}
          </pre>
          <Input
            type="password"
            size="sm"
            autoFocus
            placeholder={t('tun.linux.sudo.placeholder')}
            value={password}
            onValueChange={setPassword}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && password) {
                settle(password)
              }
            }}
          />
        </ModalBody>
        <ModalFooter className="pt-0">
          <Button size="sm" variant="light" onPress={() => settle(null)}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" color="primary" isDisabled={!password} onPress={() => settle(password)}>
            {t('common.confirm')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}

export default UiPromptModal
