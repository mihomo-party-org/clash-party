import { Button } from '@heroui/react'
import BasePage from '@renderer/components/base/base-page'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import {
  ensureSubStoreServices,
  hideSubStoreView,
  shouldUseSubStoreNativeView,
  showSubStoreView,
  subStoreFrontendPort,
  subStorePort,
  startSubStoreFrontendServer,
  startSubStoreBackendServer,
  stopSubStoreFrontendServer,
  stopSubStoreBackendServer,
  downloadSubStore
} from '@renderer/utils/ipc'
import React, { useEffect, useRef, useState } from 'react'
import { HiExternalLink } from 'react-icons/hi'
import { useTranslation } from 'react-i18next'
import { IoMdCloudDownload } from 'react-icons/io'

const SubStore: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig } = useAppConfig()
  const { useCustomSubStore, customSubStoreUrl } = appConfig || {}
  const [backendPort, setBackendPort] = useState<number | undefined>()
  const [frontendPort, setFrontendPort] = useState<number | undefined>()
  const [isUpdating, setIsUpdating] = useState(false)
  const [useNativeView, setUseNativeView] = useState<boolean | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const subStoreUrl =
    frontendPort && (useCustomSubStore || backendPort)
      ? `http://127.0.0.1:${frontendPort}?api=${useCustomSubStore ? customSubStoreUrl : `http://127.0.0.1:${backendPort}`}`
      : ''
  const getPort = async (ensureStarted = true): Promise<void> => {
    if (ensureStarted) {
      const ports = await ensureSubStoreServices()
      setBackendPort(ports.backendPort)
      setFrontendPort(ports.frontendPort)
      return
    }
    setBackendPort(await subStorePort())
    setFrontendPort(await subStoreFrontendPort())
  }
  useEffect(() => {
    void getPort().catch((error) => {
      new Notification(`${t('substore.updateFailed')}: ${error}`)
    })
  }, [t, useCustomSubStore])
  useEffect(() => {
    let active = true
    void shouldUseSubStoreNativeView()
      .then((value) => {
        if (active) setUseNativeView(value)
      })
      .catch(() => {
        if (active) setUseNativeView(false)
      })
    return () => {
      active = false
    }
  }, [])
  useEffect(() => {
    if (!useNativeView || !subStoreUrl) return
    const container = containerRef.current
    if (!container) return

    let frame: number | undefined
    const updateBounds = (): void => {
      const rect = container.getBoundingClientRect()
      void showSubStoreView(subStoreUrl, {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height
      })
    }
    const scheduleUpdate = (): void => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = undefined
        updateBounds()
      })
    }

    updateBounds()
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleUpdate)
    observer?.observe(container)
    window.addEventListener('resize', scheduleUpdate)

    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', scheduleUpdate)
      void hideSubStoreView()
    }
  }, [useNativeView, subStoreUrl])

  if (!useCustomSubStore && !backendPort) return null
  if (!frontendPort) return null
  return (
    <>
      <BasePage
        title={t('substore.title')}
        header={
          <div className="flex gap-2">
            <Button
              title={t('substore.checkUpdate')}
              isIconOnly
              size="sm"
              className="app-nodrag"
              variant="light"
              isLoading={isUpdating}
              onPress={async () => {
                try {
                  new Notification(t('substore.updating'))
                  setIsUpdating(true)
                  await downloadSubStore()
                  await stopSubStoreBackendServer()
                  await startSubStoreBackendServer()
                  await new Promise((resolve) => setTimeout(resolve, 1000))
                  setFrontendPort(0)
                  await stopSubStoreFrontendServer()
                  await startSubStoreFrontendServer()
                  await getPort(false)
                  new Notification(t('substore.updateCompleted'))
                } catch (e) {
                  new Notification(`${t('substore.updateFailed')}: ${e}`)
                } finally {
                  setIsUpdating(false)
                }
              }}
            >
              <IoMdCloudDownload className="text-lg" />
            </Button>

            <Button
              title={t('substore.openInBrowser')}
              isIconOnly
              size="sm"
              className="app-nodrag"
              variant="light"
              onPress={() => {
                open(subStoreUrl)
              }}
            >
              <HiExternalLink className="text-lg" />
            </Button>
          </div>
        }
      >
        {useNativeView === false && (
          <iframe
            className="w-full h-full"
            allow="clipboard-write; clipboard-read"
            src={subStoreUrl}
          />
        )}
        {useNativeView === true && <div ref={containerRef} className="w-full h-full" />}
      </BasePage>
    </>
  )
}

export default SubStore
