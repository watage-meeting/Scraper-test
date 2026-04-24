-- 直リンク（外部URL）残件数
select count(*) as hotlink_count
from public.gyms
where logo_image_url is not null
  and logo_image_url ~* '^https?://'
  and logo_image_url not like '%/storage/v1/object/public/%';

-- 確認用（上位100件）
select id, name, website, logo_image_url
from public.gyms
where logo_image_url is not null
  and logo_image_url ~* '^https?://'
  and logo_image_url not like '%/storage/v1/object/public/%'
order by id
limit 100;

