import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import {
  CreateLessonDto,
  CreateMaterialDto,
  CreateModuleDto,
} from './mentorship.dto';

const errorsOf = <T extends object>(cls: new () => T, body: object) =>
  validateSync(plainToInstance(cls, body)).map((e) => e.property);

const baseModule = {
  categoryId: 'c1',
  slug: 'risk-control',
  title: 'Risk control',
};

describe('DTOs da mentoria — URLs', () => {
  it('módulo SEM capa ("") é aceito (bug do E2E de 22/11)', () => {
    expect(errorsOf(CreateModuleDto, { ...baseModule, coverUrl: '' })).toEqual([]);
  });

  it('aula SEM vídeo e sem capa ("") é aceita', () => {
    expect(
      errorsOf(CreateLessonDto, { title: 'A', videoUrl: '', coverUrl: '' }),
    ).toEqual([]);
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'ftp://x', ' /x'])(
    'continua recusando %p',
    (url) => {
      expect(errorsOf(CreateModuleDto, { ...baseModule, coverUrl: url })).toEqual([
        'coverUrl',
      ]);
      expect(errorsOf(CreateLessonDto, { title: 'A', videoUrl: url })).toEqual([
        'videoUrl',
      ]);
    },
  );

  it('material continua EXIGINDO url (vazio não serve para um anexo)', () => {
    expect(errorsOf(CreateMaterialDto, { title: 'Guia', url: '' })).toEqual([
      'url',
    ]);
  });

  it('mensagem em inglês (chega à tela do admin)', () => {
    const [err] = validateSync(
      plainToInstance(CreateModuleDto, { ...baseModule, coverUrl: 'javascript:x' }),
    );
    expect(Object.values(err.constraints ?? {})[0]).toBe(
      'coverUrl must be an http(s) URL or a path starting with "/"',
    );
  });
});
