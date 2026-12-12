import {
  Button,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader
} from '@heroui/react'
import { submitSudoPassword } from '@renderer/utils/ipc'
import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const SudoPasswordModal: React.FC = () => {
  const { t } = useTranslation()
  const [prompt, setPrompt] = useState<ISudoPasswordPrompt | null>(null)
  const [password, setPassword] = useState('')
  const promptRef = useRef<ISudoPasswordPrompt | null>(null)

  useEffect(() => {
    const unsubscribe = window.electron.ipcRenderer.on('sudoPasswordPrompt', (_event, payload) => {
      const next = payload as ISudoPasswordPrompt | undefined
      if (!next?.requestId) return
      if (promptRef.current && promptRef.current.requestId !== next.requestId) {
        void submitSudoPassword(promptRef.current.requestId, null)
      }
      promptRef.current = next
      setPassword('')
      setPrompt(next)
    })

    return () => {
      unsubscribe()
      if (promptRef.current) {
        void submitSudoPassword(promptRef.current.requestId, null)
        promptRef.current = null
      }
    }
  }, [])

  if (!prompt) return null

  const settle = (value: string | null): void => {
    const current = promptRef.current
    promptRef.current = null
    setPassword('')
    setPrompt(null)
    if (current) {
      void submitSudoPassword(current.requestId, value)
    }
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

export default SudoPasswordModal
