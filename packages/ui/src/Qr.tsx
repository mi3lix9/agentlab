import * as stylex from '@stylexjs/stylex';
import { radius, space } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useEffect, useState } from 'react';

// A QR code for a phone's camera: drawn from text, or given as a picture (WhatsApp's code to link a phone). Always
// dark on white, whatever the theme: a camera reads it best so.

const styles = stylex.create({
  frame: {
    justifySelf: 'center',
    padding: space.md,
    borderRadius: radius.md,
    backgroundColor: 'white',
    lineHeight: 0,
  },
  img: (size: number) => ({ width: size, height: size }),
});

export function Qr({
  text = '',
  image,
  size = 160,
  label,
}: {
  text?: string;
  image?: string;
  size?: number;
  label: string;
}) {
  const [drawn, setDrawn] = useState('');
  useEffect(() => {
    // the encoder loads the first time a code is drawn
    if (!image)
      void import('qrcode')
        .then(({ default: QRCode }) => QRCode.toDataURL(text, { width: size * 3, margin: 1 }))
        .then(setDrawn);
  }, [text, image, size]);
  const src = image ?? drawn;
  return (
    <div {...stylex.props(styles.frame)}>
      {src && <img {...stylex.props(styles.img(size))} src={src} alt={label} />}
    </div>
  );
}
