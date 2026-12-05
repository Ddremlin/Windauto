import { useState } from 'react'
import { deletePhotos, getPhoto } from '../photos'
import { useT } from '../settingsHooks'
import { UNDERCOAT_MAX_PHOTOS, canRecognize, isConnected, recognize } from '../sync'
import { PhotoStrip } from './Photos'

interface Props {
  ids: string[]
  undercoat: string
  onPhotos: (ids: string[]) => void
  onRead: (undercoat: string) => void
}

/**
 * Фото подложки (цвета грунта): этикетка, карта цвета, экран программы или запись от руки. Снимок остаётся
 * в заказе, сервер (Claude) читает с него код оттенка («SG03», «G5»…) в поле «Подложка».
 * Новое фото читается само по себе, «Прочитать ещё раз» — все фото вместе. Без общей базы или Pro фото просто сохраняется.
 */
export default function UndercoatPhotos({ ids, undercoat, onPhotos, onRead }: Props) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const read = async (photoIds: string[]) => {
    if (!canRecognize()) return setMessage({ ok: false, text: t(isConnected() ? 'formula.needPro' : 'formula.needServer') })
    setBusy(true)
    setMessage({ ok: true, text: t('scan.busy') })
    try {
      const blobs = (await Promise.all(photoIds.slice(-UNDERCOAT_MAX_PHOTOS).map(getPhoto))).filter((b): b is Blob => !!b)
      if (!blobs.length) throw new Error(t('scan.fail'))
      const r = await recognize('undercoat', blobs)
      const next = typeof r.undercoat === 'string' ? r.undercoat.trim() : ''
      if (!next) return setMessage({ ok: false, text: t('undercoat.notFound') })
      const cur = undercoat.trim()
      // уже заполненное поле заменяем только с согласия
      if (cur && cur !== next && !confirm(t('undercoat.replace', { v: next }))) return setMessage(null)
      onRead(next)
      setMessage({ ok: !!r.confident, text: `${t('order.undercoat')}: ${next} — ${t(r.confident ? 'formula.check' : 'scan.check')}` })
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message || t('scan.fail') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="formula-photos wide">
      <span className="field-label">
        {t('undercoat.photos')} {ids.length ? `(${ids.length})` : ''}
      </span>
      <PhotoStrip
        ids={ids}
        onAdd={(added) => {
          onPhotos([...ids, ...added])
          read(added)
        }}
        onDelete={(id) => {
          deletePhotos([id])
          onPhotos(ids.filter((p) => p !== id))
        }}
      />
      {ids.length > 0 && (
        <button type="button" className="link-btn no-print" disabled={busy} onClick={() => read(ids)}>
          {t('formula.readAgain')}
        </button>
      )}
      {message && <p className={'hint' + (message.ok ? '' : ' warn-text')}>{message.text}</p>}
    </div>
  )
}
