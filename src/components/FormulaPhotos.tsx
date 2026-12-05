import { useState } from 'react'
import { countComponents, formatFormula } from '../formula'
import { deletePhotos, getPhoto } from '../photos'
import { useT } from '../settingsHooks'
import { FORMULA_MAX_PHOTOS, canRecognize, isConnected, recognize } from '../sync'
import { PhotoStrip } from './Photos'

interface Props {
  ids: string[]
  text: string
  undercoat: string
  onPhotos: (ids: string[]) => void
  // прочитанное с фото: формула и подложка (цвет грунта, если напечатан)
  onRead: (patch: { paintFormula?: string; paintUndercoat?: string }) => void
}

/**
 * Фото формулы краски под полем «Формула»: снимок остаётся в заказе, а сервер (Claude) читает с него
 * компоненты, и поле заполняется строками «Q012 - 412.5 g» (у многослойной краски — блок на каждый слой);
 * напечатанный цвет грунта попадает в «Подложку».
 * Читаются все фото сразу: слои бывают на разных распечатках. Без общей базы или Pro фото просто сохраняется.
 */
export default function FormulaPhotos({ ids, text, undercoat, onPhotos, onRead }: Props) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  // все фото формулы вместе: у двух- и трёхслойной краски слои бывают на разных распечатках
  const read = async (photoIds: string[]) => {
    if (!canRecognize()) return setMessage({ ok: false, text: t(isConnected() ? 'formula.needPro' : 'formula.needServer') })
    setBusy(true)
    setMessage({ ok: true, text: t('scan.busy') })
    try {
      const blobs = (await Promise.all(photoIds.slice(-FORMULA_MAX_PHOTOS).map(getPhoto))).filter((b): b is Blob => !!b)
      if (!blobs.length) throw new Error(t('scan.fail'))
      const r = await recognize('formula', blobs)
      const layers = r.layers ?? (r.lines ? [{ name: '', lines: r.lines }] : [])
      const next = formatFormula(layers, (n) => t('formula.layer', { n }))
      const under = (r.undercoat ?? '').trim()
      if (!next) {
        if (under && !undercoat.trim()) onRead({ paintUndercoat: under })
        return setMessage({ ok: false, text: t('formula.notFound') })
      }
      // формулу заменяем только с согласия; подложку — вместе с ней или если поле пустое
      const replace = !text.trim() || text.trim() === next || confirm(t('formula.replace'))
      const patch: { paintFormula?: string; paintUndercoat?: string } = replace ? { paintFormula: next } : {}
      if (under && (replace || !undercoat.trim())) patch.paintUndercoat = under
      if (Object.keys(patch).length) onRead(patch)
      if (!replace) return setMessage(null)
      const n = countComponents(next)
      const layerCount = next.split('\n\n').length
      setMessage(
        !r.confident
          ? { ok: false, text: t('scan.check') }
          : { ok: true, text: layerCount > 1 ? t('formula.doneLayers', { n, l: layerCount }) : t('formula.done', { n }) },
      )
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message || t('scan.fail') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="formula-photos wide">
      <span className="field-label">
        {t('formula.photos')} {ids.length ? `(${ids.length})` : ''}
      </span>
      <PhotoStrip
        ids={ids}
        onAdd={(added) => {
          const all = [...ids, ...added]
          onPhotos(all)
          read(all)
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
