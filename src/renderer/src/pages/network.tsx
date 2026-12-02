import BasePage from '@renderer/components/base/base-page'
import NetworkTopologyCard from '@renderer/components/network/network-topology'
import NetworkIPCard from '@renderer/components/network/network-ip'
import NetworkLatencyCard from '@renderer/components/network/network-latency'
import React, { useState, useEffect, useCallback } from 'react'
import {
  DndContext,
  closestCorners,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useTranslation } from 'react-i18next'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { DEFAULT_NETWORK_INFO_CARD_ORDER } from '../../../shared/appConfig'

function mergeNetworkInfoCardOrder(saved: string[] = []): NetworkInfoCardKey[] {
  const valid = saved.filter((key): key is NetworkInfoCardKey =>
    DEFAULT_NETWORK_INFO_CARD_ORDER.includes(key as NetworkInfoCardKey)
  )
  const missing = DEFAULT_NETWORK_INFO_CARD_ORDER.filter((key) => !valid.includes(key))
  return [...valid, ...missing]
}

interface SortableNetworkInfoCardProps {
  id: NetworkInfoCardKey
  order: number
  children: React.ReactNode
}

const SortableNetworkInfoCard: React.FC<SortableNetworkInfoCardProps> = ({
  id,
  order,
  children
}) => {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform: tf,
    transition,
    isDragging
  } = useSortable({ id })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      style={{
        position: 'relative',
        transform: CSS.Transform.toString(transform),
        transition,
        order,
        zIndex: isDragging ? 'calc(infinity)' : undefined
      }}
      className={`w-full ${isDragging ? 'scale-[0.98] tap-highlight-transparent' : ''}`}
    >
      {children}
    </div>
  )
}

const NetworkPage: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig } = useAppConfig()
  const [cardOrder, setCardOrder] = useState<NetworkInfoCardKey[]>(() =>
    mergeNetworkInfoCardOrder(appConfig?.networkInfoCardOrder)
  )
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }))

  useEffect(() => {
    setCardOrder(mergeNetworkInfoCardOrder(appConfig?.networkInfoCardOrder))
  }, [appConfig?.networkInfoCardOrder])

  const handleCardDragEnd = useCallback(
    async (event: DragEndEvent): Promise<void> => {
      const { active, over } = event
      if (!over || active.id === over.id) return

      const activeId = active.id as NetworkInfoCardKey
      const overId = over.id as NetworkInfoCardKey
      const activeIndex = cardOrder.indexOf(activeId)
      const overIndex = cardOrder.indexOf(overId)
      if (activeIndex === -1 || overIndex === -1) return

      const nextOrder = arrayMove(cardOrder, activeIndex, overIndex)
      setCardOrder(nextOrder)
      await patchAppConfig({ networkInfoCardOrder: nextOrder })
    },
    [cardOrder, patchAppConfig]
  )

  return (
    <BasePage title={t('network.title')}>
      <div className="m-2 flex flex-col gap-4">
        <div style={{ overflowX: 'clip' }} className="flex flex-col gap-4">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCorners}
            onDragEnd={handleCardDragEnd}
          >
            <SortableContext items={cardOrder} strategy={verticalListSortingStrategy}>
              <SortableNetworkInfoCard id="ip" order={cardOrder.indexOf('ip')}>
                <NetworkIPCard />
              </SortableNetworkInfoCard>

              <SortableNetworkInfoCard id="topology" order={cardOrder.indexOf('topology')}>
                <NetworkTopologyCard />
              </SortableNetworkInfoCard>

              <SortableNetworkInfoCard id="latency" order={cardOrder.indexOf('latency')}>
                <NetworkLatencyCard />
              </SortableNetworkInfoCard>
            </SortableContext>
          </DndContext>
        </div>
      </div>
    </BasePage>
  )
}

export default NetworkPage
